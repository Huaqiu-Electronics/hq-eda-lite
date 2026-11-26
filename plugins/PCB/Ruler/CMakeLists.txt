# 内置尺子：runtime go_wasm。不再构建 native_dll；资源经 sync.cmake 同步。
# M6：仅 plugin.wasip2.wasm（桌面）+ jco/（页内）；已去掉 wasip1 plugin.wasm 双编。
# wasip2 缺省 -tags witbridge（hqpcb:host/op）；-DPCB_WASI_WITBRIDGE=0 关闭。
# Windows / macOS / Linux 均经 build_wasm.cmake（cmake -P），不依赖 bash。
cmake_minimum_required(VERSION 3.16)

get_filename_component(PCB_RULER_DIR "${CMAKE_CURRENT_LIST_DIR}" ABSOLUTE)
get_filename_component(PCB_REPO_ROOT "${CMAKE_CURRENT_LIST_DIR}/../../../.." ABSOLUTE)

find_program(PCB_TINYGO_EXE NAMES tinygo tinygo.exe
    HINTS
        ENV PCB_TINYGO_HOME
        "$ENV{PCB_TINYGO_HOME}/bin"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/pcb_tinygo_stage/bin"
        "${PCB_REPO_ROOT}/cmake-build-debug/Runtime/App/pcb_tinygo_stage/bin"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/tinygo/x86_64/bin"
        "${PCB_REPO_ROOT}/cmake-build-debug/Runtime/App/tinygo/x86_64/bin"
        "${PCB_REPO_ROOT}/build/pcb_tool_cache"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/HQ PCB.app/Contents/Resources/tinygo/arm64/bin"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/HQ PCB.app/Contents/Resources/tinygo/x64/bin"
)
if(PCB_TINYGO_EXE AND EXISTS "${PCB_RULER_DIR}/main.go"
        AND EXISTS "${PCB_RULER_DIR}/build_wasm.cmake")
    set(_ruler_wasm_p2 "${PCB_RULER_DIR}/plugin.wasip2.wasm")
    set(_ruler_wasm_deps
        "${PCB_RULER_DIR}/main.go"
        "${PCB_RULER_DIR}/go.mod"
        "${PCB_RULER_DIR}/build_wasm.cmake"
        "${PCB_REPO_ROOT}/sdk/go/hqeda/plugin.go"
        "${PCB_REPO_ROOT}/sdk/go/hqeda/plugin_pump_wit.go"
        "${PCB_REPO_ROOT}/sdk/go/hqeda/pcb.go"
        "${PCB_REPO_ROOT}/sdk/go/hqeda/action.go"
    )
    set(_ruler_jco_stamp "${PCB_RULER_DIR}/jco/.pcb_jco.stamp")
    # 桌面主产物（wasip2 + witbridge）+ M6 页内 jco/（有 npm 时；无 npm 仍写 stamp）。
    add_custom_command(
        OUTPUT "${_ruler_wasm_p2}" "${_ruler_jco_stamp}"
        COMMAND ${CMAKE_COMMAND} -E echo
                "Prebuilding builtin.ruler plugin.wasip2.wasm (wasip2 + witbridge)"
        COMMAND ${CMAKE_COMMAND}
                "-DPCB_RULER_DIR=${PCB_RULER_DIR}"
                "-DPCB_REPO_ROOT=${PCB_REPO_ROOT}"
                "-DPCB_TINYGO_EXE=${PCB_TINYGO_EXE}"
                "-DPCB_WASI_TARGET=wasip2"
                -P "${PCB_RULER_DIR}/build_wasm.cmake"
        COMMAND ${CMAKE_COMMAND} -E echo
                "M6 jco transpile builtin.ruler → jco/ (skip if npm missing)"
        COMMAND ${CMAKE_COMMAND}
                "-DPCB_RULER_DIR=${PCB_RULER_DIR}"
                -P "${PCB_RULER_DIR}/jco_transpile.cmake"
        WORKING_DIRECTORY "${PCB_RULER_DIR}"
        DEPENDS ${_ruler_wasm_deps}
                "${PCB_REPO_ROOT}/sdk/wit/hqpcb-host.wit"
                "${PCB_REPO_ROOT}/sdk/go/hqeda/pcb_call_wit.go"
                "${PCB_RULER_DIR}/jco_transpile.cmake"
        COMMENT "TinyGo wasip2 + jco transpile → plugin.wasip2.wasm / jco/"
        VERBATIM
    )
    add_custom_target(BuiltinRulerWasm ALL
        DEPENDS "${_ruler_wasm_p2}" "${_ruler_jco_stamp}")
else()
    message(STATUS
        "Builtin Ruler: tinygo/build_wasm.cmake unavailable; "
        "plugin.wasip2.wasm compiles at runtime via GoWasmResident")
endif()
