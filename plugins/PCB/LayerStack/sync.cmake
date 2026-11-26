# LayerStack：Setup → Layer Stack 模态页（javascript + HQML）。
# Debug：全量源码，不预编译。
# Release：可预编译；WebView 仍需同包 HQML / main.js / assets。

# WebView：Release 预编译后仍部署 HQML 源与 main.js / pages / assets / i18n。
set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "main.js"
    "main.bundle.js"
    "pages/**"
    "assets/**"
    "i18n/**"
    "qml/**"
)
set(PCB_PLUGIN_SYNC_EXCLUDE
    "sync.cmake"
    "CMakeLists.txt"
    "Debug/**"
    "Release/**"
    ".cache/**"
    "tests/**"
)
set(PCB_PLUGIN_HQML_PRECOMPILE OFF)
set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES "")
set(PCB_PLUGIN_HQML_PRECOMPILE_THEMES light dark)
set(PCB_PLUGIN_HQML_PRECOMPILE_LOCALES zh-CN en-US)
set(PCB_PLUGIN_KEEP_HQML_SOURCES ON)

if(PCB_BUILTIN_SYNC_FAMILY STREQUAL "RELEASE")
    set(PCB_PLUGIN_HQML_PRECOMPILE ON)
    set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES layer_stack)
    set(PCB_PLUGIN_HQML_AOT_MODE page)
endif()
