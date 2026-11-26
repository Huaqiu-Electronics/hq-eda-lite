# Go WASM 尺子插件：仅发布预编译 wasm + HQML 资源，不发布 Go 源码。
# M6：优先 plugin.wasip2.wasm；无 pcb-wit-run/wac 时宿主回落 plugin.wasm（文件桥）。
# 页内 jco/** 供 Worker；wasip1 plugin.wasm 必须同步，否则桌面 wasip2 启动失败后无回落。
if(NOT DEFINED PCB_BUILTIN_SYNC_CONFIG OR PCB_BUILTIN_SYNC_CONFIG STREQUAL "")
    set(PCB_BUILTIN_SYNC_CONFIG "Debug")
endif()
set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "entry.js"
    "plugin.wasip2.wasm"
    "plugin.wasm"
    "jco/**"
    "pages/**"
    "icons/**"
    "i18n/**"
    "themes/**"
)
set(PCB_PLUGIN_SYNC_EXCLUDE
    "main.go"
    "go.mod"
    "go.sum"
    "*.go"
    "legacy_native/**"
    "BuiltinRulerPlugin.*"
    "libBuiltinRulerPlugin.*"
    "CMakeLists.txt"
    "Debug/**"
    "Release/**"
)
