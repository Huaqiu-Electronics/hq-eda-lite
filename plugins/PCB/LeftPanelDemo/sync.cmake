# LeftPanelDemo：大型 HQML 左栏。
# Debug：全量源码，不预编译。
# Release：桌面 AOT 预编译 + 仍同步 pages/icons/i18n/main.js，供 hqpcb-web WebView
#          同包加载 JS+HQML（不得依赖源码树）。

set(PCB_PLUGIN_SYNC_INCLUDE
    "plugin.yaml"
    "main.js"
    "main.bundle.js"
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
# WebView：预编译时仍部署 HQML 源页面与 main.js（见 SyncBuiltinPlugins KEEP_HQML）。
set(PCB_PLUGIN_KEEP_HQML_SOURCES ON)

if(PCB_BUILTIN_SYNC_FAMILY STREQUAL "RELEASE")
    set(PCB_PLUGIN_HQML_PRECOMPILE ON)
    # fill_style_compact 与 fill_style 同源，但缓存键按 bundleId 区分，需各编一份。
    set(PCB_PLUGIN_HQML_PRECOMPILE_BUNDLES
        left_panel
        input_name
        fill_style
        fill_style_objects
        system_color
        system_opacity
        fill_style_compact
        color_pick
    )
    # 命令面板：AOT 内层 page。
    set(PCB_PLUGIN_HQML_AOT_MODE page)
endif()
