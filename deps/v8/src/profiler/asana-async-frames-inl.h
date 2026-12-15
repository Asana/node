// Copyright 2026 Asana, Inc. All rights reserved.
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef V8_PROFILER_ASANA_ASYNC_FRAMES_INL_H_
#define V8_PROFILER_ASANA_ASYNC_FRAMES_INL_H_

#include <algorithm>

#include "include/v8-promise.h"
#include "src/builtins/builtins-promise.h"
#include "src/execution/frame-constants.h"
#include "src/execution/frames-inl.h"
#include "src/execution/isolate.h"
#include "src/objects/code-inl.h"
#include "src/objects/contexts-inl.h"
#include "src/objects/js-function-inl.h"
#include "src/objects/js-generator-inl.h"
#include "src/objects/js-promise-inl.h"
#include "src/objects/microtask-inl.h"
#include "src/objects/promise-inl.h"
#include "src/objects/shared-function-info-inl.h"

namespace v8 {
namespace internal {

// With --asana-cpu-profiler-async-frames, CPU profiler samples taken inside a
// resumed async function end with the async functions awaiting it, the way
// Error.stack does (see CaptureAsyncStackTrace in isolate.cc). Each async frame
// is encoded like an interpreted frame (bytecode array + bytecode offset), so
// the existing symbolizer resolves it.
//
// This runs inside the sampler's signal handler while the thread is stopped
// outside of GC, so it must not allocate, create handles, or call
// V8_EXPORT_PRIVATE functions, and it checks the type of everything it reads.
class AsanaAsyncFrames {
 public:
  // |js_entry_sp| is the stack's upper bound, as given to the frame iterator.
  AsanaAsyncFrames(Isolate* isolate, Address js_entry_sp)
      : isolate_(isolate), js_entry_sp_(js_entry_sp) {}

  // Call before advancing |it|, with the interrupted frame pointer.
  void Start(const StackFrameIteratorForProfiler& it, Address top_fp,
             Address fast_c_fp) {
    // GetStackSample returns before this during GC; don't depend on it.
    if (isolate_->heap()->IsInGC()) return;
    FindCurrentTask();
    // The iterator can skip the interrupted JS frame, since the sample's pc
    // stands in for it. With a fast C call, |top_fp| is the C function's.
    if (StackFrame::IsJavaScript(it.top_frame_type()) &&
        fast_c_fp == kNullAddress &&
        (it.done() || it.frame()->fp() != top_fp)) {
      ConsiderFrame(top_fp, 0);
    }
  }

  // Call for each sync frame, before it is stored at |index|.
  void OnSyncFrame(StackFrame* frame, size_t index) {
    if (resumed_function_ == kNullAddress || found_resumed_frame_) return;
    if (candidate_) {
      // The resumed frame is the innermost match called by the microtask
      // machinery. Other matches are recursive calls, re-entries from C++, or
      // calls that drained another microtask queue further up the stack. The
      // iterator skips stub frames, so an await resume shows up as a call from
      // the await closure's frame, and other tasks as a call from a stub frame
      // followed by an exit frame or the end of the walk.
      if (frame->is_javascript()) {
        if (await_closure_ != kNullAddress &&
            FunctionOf(frame->fp()) == await_closure_) {
          found_resumed_frame_ = true;
          return;
        }
      } else if (candidate_called_by_queue_) {
        found_resumed_frame_ = true;
        return;
      }
      candidate_ = false;
    }
    if (frame->is_javascript()) ConsiderFrame(frame->fp(), index + 1);
  }

  // Drops the microtask machinery below the resumed frame and appends the
  // awaiting async functions, up to the first that can't be read. Returns the
  // new frame count. Leaves the sample alone unless the resumed frame was
  // found, and appends nothing on a promise cycle.
  size_t Finish(void** frames, size_t count, size_t limit) {
    // A candidate still pending ended the walk, or filled the sample, in which
    // case accepting it changes nothing.
    if (candidate_ && candidate_called_by_queue_) found_resumed_frame_ = true;
    if (!found_resumed_frame_) return count;
    count = resumed_frame_end_;
    if (promise_.is_null()) return count;
    // A promise cycle never ends the walk; Brent's algorithm stops it after at
    // most one extra lap. The walk counts frames past |limit| without storing
    // them, so a full sample can't hide a cycle.
    Tagged<JSPromise> promise = promise_;
    Tagged<JSPromise> lap_start = promise;
    size_t lap_start_count = count;
    size_t previous_lap_start_count = count;
    int lap_length = 1;
    int steps_in_lap = 0;
    for (int step = 0;; ++step) {
      if (step == kMaxSteps) {
        // No cycle was detected, so none starts before the previous lap start
        // and ends before the last one: the frames up to it are all distinct.
        count = previous_lap_start_count;
        break;
      }
      if (!NextAsyncFrame(&promise, frames, limit, &count)) break;
      if (promise == lap_start) return resumed_frame_end_;
      if (++steps_in_lap == lap_length) {
        lap_start = promise;
        previous_lap_start_count = lap_start_count;
        lap_start_count = count;
        lap_length *= 2;
        steps_in_lap = 0;
      }
    }
    return std::min(count, limit);
  }

 private:
  // Independent of the cycle check: the walk must stay bounded even if a port
  // breaks it.
  static constexpr int kMaxSteps = 1024;
  static constexpr int kMaxStubHops = 8;

  static Address FunctionOf(Address fp) {
    return base::Memory<Address>(fp + StandardFrameConstants::kFunctionOffset);
  }

  void ConsiderFrame(Address fp, size_t frame_end) {
    if (resumed_function_ == kNullAddress || FunctionOf(fp) != resumed_function_) {
      return;
    }
    candidate_ = true;
    candidate_called_by_queue_ = CalledByMicrotaskQueue(fp);
    resumed_frame_end_ = frame_end;
  }

  // The microtask queue runs from an entry frame through stub frames only
  // (RunMicrotasks, the reaction job builtins, AsyncGeneratorResumeNext).
  // Other stubs that call JS, such as CallProxy, are reached from C++ through
  // JSEntryTrampoline's internal frame, or from JS.
  bool CalledByMicrotaskQueue(Address fp) const {
    for (int hop = 0; hop < kMaxStubHops; ++hop) {
      Address caller_fp =
          base::Memory<Address>(fp + StandardFrameConstants::kCallerFPOffset);
      // The outermost entry frame's fp is js_entry_sp.
      if (caller_fp <= fp || caller_fp > js_entry_sp_ ||
          !IsAligned(caller_fp, kSystemPointerSize)) {
        return false;
      }
      intptr_t marker = base::Memory<intptr_t>(
          caller_fp + CommonFrameConstants::kContextOrFrameTypeOffset);
      if (marker == StackFrame::TypeToMarker(StackFrame::ENTRY)) return hop > 0;
      if (marker != StackFrame::TypeToMarker(StackFrame::STUB) ||
          caller_fp == js_entry_sp_) {
        return false;
      }
      fp = caller_fp;
    }
    return false;
  }

  void FindCurrentTask() {
    Tagged<Object> task = isolate_->root(RootIndex::kCurrentMicrotask);
    if (IsPromiseReactionJobTask(task)) {
      Tagged<PromiseReactionJobTask> job = Cast<PromiseReactionJobTask>(task);
      Tagged<Object> handler = job->handler();
      Tagged<JSGeneratorObject> generator;
      if (IsAwaitFulfillHandler(handler) || IsAwaitRejectHandler(handler)) {
        if (!TryGetGenerator(handler, &generator) ||
            !generator->is_executing()) {
          return;
        }
        await_closure_ = handler.ptr();
        resumed_function_ = generator->function().ptr();
        TryGetGeneratorPromise(generator, &promise_);
        return;
      }
      if (IsJSFunction(handler)) resumed_function_ = handler.ptr();
      Tagged<Object> next = job->promise_or_capability();
      if (IsJSPromise(next)) promise_ = Cast<JSPromise>(next);
    } else if (IsPromiseResolveThenableJobTask(task)) {
      Tagged<PromiseResolveThenableJobTask> job =
          Cast<PromiseResolveThenableJobTask>(task);
      Tagged<Object> then = job->then();
      if (IsJSFunction(then)) resumed_function_ = then.ptr();
      Tagged<Object> next = job->promise_to_resolve();
      if (IsJSPromise(next)) promise_ = Cast<JSPromise>(next);
    }
  }

  bool NextAsyncFrame(Tagged<JSPromise>* promise, void** frames, size_t limit,
                      size_t* count) {
    if (JSPromise::StatusBits::decode((*promise)->flags()) !=
        Promise::kPending) {
      return false;
    }
    Tagged<Object> reactions = (*promise)->reactions();
    if (!IsPromiseReaction(reactions)) return false;
    Tagged<PromiseReaction> reaction = Cast<PromiseReaction>(reactions);
    if (!IsSmi(reaction->next())) return false;
    Tagged<Object> fulfill = reaction->fulfill_handler();

    if (IsAwaitFulfillHandler(fulfill)) {
      Tagged<JSGeneratorObject> generator;
      if (!TryGetGenerator(fulfill, &generator) ||
          !generator->is_suspended()) {
        return false;
      }
      return AppendGeneratorFrame(generator, frames, limit, count) &&
             TryGetGeneratorPromise(generator, promise);
    }
    if (IsBuiltinClosure(fulfill,
                         RootIndex::kPromiseAllResolveElementClosureSharedFun) ||
        IsBuiltinClosure(
            fulfill,
            RootIndex::kPromiseAllSettledResolveElementClosureSharedFun)) {
      return TryGetCombinatorPromise(
          fulfill, PromiseBuiltins::kPromiseAllResolveElementCapabilitySlot,
          promise);
    }
    Tagged<Object> reject = reaction->reject_handler();
    if (IsBuiltinClosure(reject,
                         RootIndex::kPromiseAnyRejectElementClosureSharedFun)) {
      return TryGetCombinatorPromise(
          reject, PromiseBuiltins::kPromiseAnyRejectElementCapabilitySlot,
          promise);
    }
    if (IsBuiltinClosure(fulfill,
                         RootIndex::kPromiseCapabilityDefaultResolveSharedFun)) {
      Tagged<Context> context = Cast<JSFunction>(fulfill)->context();
      if (PromiseBuiltins::kPromiseIfNotResolvedSlot >= context->length()) {
        return false;
      }
      return TryCastPromise(
          context->GetNoCell(PromiseBuiltins::kPromiseIfNotResolvedSlot),
          promise);
    }
    Tagged<Object> next = reaction->promise_or_capability();
    if (IsPromiseCapability(next)) {
      next = Cast<PromiseCapability>(next)->promise();
    }
    return TryCastPromise(next, promise);
  }

  // Stores the frame only while |*count| is below |limit|.
  bool AppendGeneratorFrame(Tagged<JSGeneratorObject> generator, void** frames,
                            size_t limit, size_t* count) {
    Tagged<Object> position = generator->input_or_debug_pos();
    if (!IsSmi(position)) return false;
    Tagged<Object> data =
        generator->function()->shared()->GetTrustedData(isolate_);
    if (Tagged<Code> code; TryCast(data, &code)) {
      // bytecode_or_interpreter_data() CHECKs the kind.
      if (code->kind() != CodeKind::BASELINE) return false;
      data = code->bytecode_or_interpreter_data();
    }
    if (Tagged<InterpreterData> interpreter_data;
        TryCast(data, &interpreter_data)) {
      data = interpreter_data->bytecode_array();
    }
    Tagged<BytecodeArray> bytecode;
    if (!TryCast(data, &bytecode)) return false;
    // Same encoding as an interpreted frame's bytecode offset slot.
    int offset = Smi::ToInt(position);
    int index = offset - (BytecodeArray::kHeaderSize - kHeapObjectTag);
    if (index < 0 || index >= bytecode->length()) return false;
    if (*count < limit) {
      frames[*count] = reinterpret_cast<void*>(bytecode.ptr() + offset);
    }
    ++*count;
    return true;
  }

  bool TryGetCombinatorPromise(Tagged<Object> closure, int capability_slot,
                               Tagged<JSPromise>* promise) {
    Tagged<Context> context = Cast<JSFunction>(closure)->context();
    // A NativeContext means the element closure already ran.
    if (IsNativeContext(context) || capability_slot >= context->length()) {
      return false;
    }
    Tagged<Object> capability = context->GetNoCell(capability_slot);
    if (!IsPromiseCapability(capability)) return false;
    return TryCastPromise(Cast<PromiseCapability>(capability)->promise(),
                          promise);
  }

  static bool TryGetGeneratorPromise(Tagged<JSGeneratorObject> generator,
                                     Tagged<JSPromise>* promise) {
    if (IsJSAsyncFunctionObject(generator)) {
      return TryCastPromise(
          Cast<JSAsyncFunctionObject>(generator)->promise(), promise);
    }
    if (!IsJSAsyncGeneratorObject(generator)) return false;
    Tagged<Object> queue = Cast<JSAsyncGeneratorObject>(generator)->queue();
    if (!IsAsyncGeneratorRequest(queue)) return false;
    return TryCastPromise(Cast<AsyncGeneratorRequest>(queue)->promise(),
                          promise);
  }

  static bool TryGetGenerator(Tagged<Object> await_handler,
                              Tagged<JSGeneratorObject>* generator) {
    Tagged<Context> context = Cast<JSFunction>(await_handler)->context();
    if (Context::EXTENSION_INDEX >= context->length()) return false;
    Tagged<Object> extension = context->GetNoCell(Context::EXTENSION_INDEX);
    if (!IsJSGeneratorObject(extension)) return false;
    *generator = Cast<JSGeneratorObject>(extension);
    return true;
  }

  static bool TryCastPromise(Tagged<Object> object,
                             Tagged<JSPromise>* promise) {
    if (!IsJSPromise(object)) return false;
    *promise = Cast<JSPromise>(object);
    return true;
  }

  bool IsAwaitFulfillHandler(Tagged<Object> handler) const {
    return IsBuiltinClosure(
               handler, RootIndex::kAsyncFunctionAwaitResolveClosureSharedFun) ||
           IsBuiltinClosure(
               handler,
               RootIndex::kAsyncGeneratorAwaitResolveClosureSharedFun) ||
           IsBuiltinClosure(
               handler,
               RootIndex::kAsyncGeneratorYieldWithAwaitResolveClosureSharedFun);
  }

  bool IsAwaitRejectHandler(Tagged<Object> handler) const {
    return IsBuiltinClosure(
               handler, RootIndex::kAsyncFunctionAwaitRejectClosureSharedFun) ||
           IsBuiltinClosure(handler,
                            RootIndex::kAsyncGeneratorAwaitRejectClosureSharedFun);
  }

  bool IsBuiltinClosure(Tagged<Object> object, RootIndex shared) const {
    return IsJSFunction(object) &&
           Cast<JSFunction>(object)->shared().ptr() ==
               isolate_->root(shared).ptr();
  }

  Isolate* const isolate_;
  const Address js_entry_sp_;
  Tagged<JSPromise> promise_;
  Address resumed_function_ = kNullAddress;
  Address await_closure_ = kNullAddress;
  bool candidate_ = false;
  bool candidate_called_by_queue_ = false;
  bool found_resumed_frame_ = false;
  size_t resumed_frame_end_ = 0;
};

}  // namespace internal
}  // namespace v8

#endif  // V8_PROFILER_ASANA_ASYNC_FRAMES_INL_H_
