{
  "targets": [
    {
      "target_name": "async_stack_sampler",
      "sources": ["async_stack_sampler.cc"],
      "cflags_cc": ["-std=c++20", "-O2"],
      "cflags_cc!": ["-std=gnu++17", "-std=c++17"]
    }
  ]
}
