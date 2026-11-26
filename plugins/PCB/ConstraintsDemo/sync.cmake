# ConstraintsDemo：大型 HQML 约束对话框。
# Debug：全量源码，不预编译。
# Release：预编译全部页面；WebView 仍需 main.js + pages（KEEP_HQML）。

set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "main.js"
    "main.bundle.js"
    "pages/**"
    "icons/**"
    "i18n/**"
    "themes/**"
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
    set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES
        constraints
        clearance_priority
    )
    # 以 showMPModal 打开：AOT 合并模态壳。
    set(PCB_PLUGIN_HQML_AOT_MODE modal)
endif()
