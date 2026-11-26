# Property：大型 HQML 属性面板。
# Debug：全量源码，不预编译。
# Release：预编译 property；不传 pages 下 HQML/HQSS 与 components。

# WebView：Release 预编译后仍部署 HQML 源与 main.js / property_i18n.js / icons / i18n。
set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "main.js"
    "main.bundle.js"
    "property_i18n.js"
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
    "tests/**"
)
set(PCB_PLUGIN_HQML_PRECOMPILE OFF)
set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES "")
set(PCB_PLUGIN_HQML_PRECOMPILE_THEMES light dark)
set(PCB_PLUGIN_HQML_PRECOMPILE_LOCALES zh-CN en-US)
set(PCB_PLUGIN_KEEP_HQML_SOURCES ON)

if(PCB_BUILTIN_SYNC_FAMILY STREQUAL "RELEASE")
    set(PCB_PLUGIN_HQML_PRECOMPILE ON)
    set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES property)
    set(PCB_PLUGIN_HQML_AOT_MODE page)
endif()
