# Sch LeftPanel：文件 / 元件树 / 网络树 HQML dock。
set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "main.js"
    "pages/**"
    "icons/**"
    "i18n/**"
)
set(PCB_PLUGIN_SYNC_EXCLUDE
    "sync.cmake"
    "CMakeLists.txt"
    "Debug/**"
    "Release/**"
    ".cache/**"
)
set(PCB_PLUGIN_HQML_PRECOMPILE OFF)
set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES "")
set(PCB_PLUGIN_HQML_PRECOMPILE_THEMES light dark)
set(PCB_PLUGIN_HQML_PRECOMPILE_LOCALES zh-CN en-US)
set(PCB_PLUGIN_KEEP_HQML_SOURCES ON)

if(PCB_BUILTIN_SYNC_FAMILY STREQUAL "RELEASE")
    set(PCB_PLUGIN_HQML_PRECOMPILE ON)
    set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES left_panel)
    set(PCB_PLUGIN_HQML_AOT_MODE page)
endif()
