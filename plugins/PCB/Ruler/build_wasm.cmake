# 跨平台预编译 builtin.ruler → plugin.wasm（TinyGo -opt=z + Binaryen -Oz）。
# 用法：cmake -DPCB_RULER_DIR=... -DPCB_REPO_ROOT=... [-DPCB_TINYGO_EXE=...] -P build_wasm.cmake
#
# WASI 目标：-DPCB_WASI_TARGET=wasip1|wasip2（或环境变量 PCB_GOSCRIPT_WASI_TARGET / PCB_WASI_TARGET）。
# M5 缺省 wasip2 → plugin.wasip2.wasm；CMakeLists 另显式编 wasip1 → plugin.wasm（页内 MemFS）。
# wasip2 需 wasm-tools；不对组件跑 Binaryen（避免破坏 component model）。
#
# M3 WIT：wasip2 缺省 -tags witbridge + sdk/wit（hqpcb:host/op）；-DPCB_WASI_WITBRIDGE=0 关闭。
#
# Windows / macOS / Linux 共用；不依赖 bash。精简 Guest SDK（去掉 Arrow Flight / 本机 IPC）。

cmake_minimum_required(VERSION 3.16)

# --- WASI 目标 ---
if(NOT PCB_WASI_TARGET)
    if(DEFINED ENV{PCB_WASI_TARGET} AND NOT "$ENV{PCB_WASI_TARGET}" STREQUAL "")
        set(PCB_WASI_TARGET "$ENV{PCB_WASI_TARGET}")
    elseif(DEFINED ENV{PCB_GOSCRIPT_WASI_TARGET}
           AND NOT "$ENV{PCB_GOSCRIPT_WASI_TARGET}" STREQUAL "")
        set(PCB_WASI_TARGET "$ENV{PCB_GOSCRIPT_WASI_TARGET}")
    else()
        set(PCB_WASI_TARGET "wasip2")
    endif()
endif()
string(TOLOWER "${PCB_WASI_TARGET}" PCB_WASI_TARGET)
if(NOT PCB_WASI_TARGET STREQUAL "wasip1" AND NOT PCB_WASI_TARGET STREQUAL "wasip2")
    message(FATAL_ERROR "build_wasm: PCB_WASI_TARGET must be wasip1 or wasip2 (got ${PCB_WASI_TARGET})")
endif()

# --- M3 witbridge（wasip2 缺省 ON）---
if(NOT DEFINED PCB_WASI_WITBRIDGE)
    if(DEFINED ENV{PCB_WASI_WITBRIDGE} AND NOT "$ENV{PCB_WASI_WITBRIDGE}" STREQUAL "")
        set(PCB_WASI_WITBRIDGE "$ENV{PCB_WASI_WITBRIDGE}")
    elseif(PCB_WASI_TARGET STREQUAL "wasip2")
        set(PCB_WASI_WITBRIDGE ON)
    else()
        set(PCB_WASI_WITBRIDGE OFF)
    endif()
endif()
if(PCB_WASI_WITBRIDGE STREQUAL "0" OR PCB_WASI_WITBRIDGE STREQUAL "OFF"
   OR PCB_WASI_WITBRIDGE STREQUAL "off" OR PCB_WASI_WITBRIDGE STREQUAL "false")
    set(PCB_WASI_WITBRIDGE OFF)
else()
    if(PCB_WASI_WITBRIDGE)
        set(PCB_WASI_WITBRIDGE ON)
    endif()
endif()
if(PCB_WASI_WITBRIDGE AND NOT PCB_WASI_TARGET STREQUAL "wasip2")
    message(FATAL_ERROR "build_wasm: PCB_WASI_WITBRIDGE requires PCB_WASI_TARGET=wasip2")
endif()
if(NOT PCB_RULER_DIR OR NOT EXISTS "${PCB_RULER_DIR}/main.go")
    message(FATAL_ERROR "build_wasm: PCB_RULER_DIR missing or no main.go")
endif()
if(NOT PCB_REPO_ROOT OR NOT EXISTS "${PCB_REPO_ROOT}/sdk/go/hqeda")
    message(FATAL_ERROR "build_wasm: PCB_REPO_ROOT missing or no sdk/go/hqeda")
endif()

set(_sdk_src "${PCB_REPO_ROOT}/sdk/go/hqeda")
if(PCB_WASI_TARGET STREQUAL "wasip2")
    if(DEFINED ENV{PCB_WASI_REPLACE} AND "$ENV{PCB_WASI_REPLACE}" STREQUAL "1")
        set(_out "${PCB_RULER_DIR}/plugin.wasm")
    else()
        set(_out "${PCB_RULER_DIR}/plugin.wasip2.wasm")
    endif()
else()
    set(_out "${PCB_RULER_DIR}/plugin.wasm")
endif()
set(_out_raw "${_out}.raw")
message(STATUS "build_wasm: target=${PCB_WASI_TARGET} witbridge=${PCB_WASI_WITBRIDGE} out=${_out}")
if(PCB_WASI_WITBRIDGE AND NOT EXISTS "${PCB_REPO_ROOT}/sdk/wit/hqpcb-host.wit")
    message(FATAL_ERROR "build_wasm: witbridge needs sdk/wit/hqpcb-host.wit under PCB_REPO_ROOT")
endif()

# --- 定位 tinygo / go / wasm-opt（优先环境变量与捆绑目录）---
if(NOT PCB_TINYGO_EXE OR NOT EXISTS "${PCB_TINYGO_EXE}")
    unset(PCB_TINYGO_EXE CACHE)
    if(DEFINED ENV{PCB_TINYGO_HOME} AND EXISTS "$ENV{PCB_TINYGO_HOME}")
        find_program(PCB_TINYGO_EXE NAMES tinygo tinygo.exe
            HINTS "$ENV{PCB_TINYGO_HOME}" "$ENV{PCB_TINYGO_HOME}/bin" NO_DEFAULT_PATH)
    endif()
endif()
if(NOT PCB_TINYGO_EXE)
    find_program(PCB_TINYGO_EXE NAMES tinygo tinygo.exe)
endif()
if(NOT PCB_TINYGO_EXE)
    message(FATAL_ERROR "build_wasm: tinygo not found (set PCB_TINYGO_HOME or PATH)")
endif()

get_filename_component(_tg_bin_dir "${PCB_TINYGO_EXE}" DIRECTORY)
get_filename_component(_tg_root "${_tg_bin_dir}" DIRECTORY)
if(DEFINED ENV{PCB_TINYGO_HOME} AND EXISTS "$ENV{PCB_TINYGO_HOME}")
    set(_tg_root "$ENV{PCB_TINYGO_HOME}")
elseif(DEFINED ENV{TINYGOROOT} AND EXISTS "$ENV{TINYGOROOT}")
    set(_tg_root "$ENV{TINYGOROOT}")
endif()

# 不依赖本机 go：优先 PCB_GO_HOME / 仓库工具缓存 / App stage。
find_program(PCB_GO_EXE NAMES go go.exe
    HINTS
        ENV PCB_GO_HOME
        "$ENV{PCB_GO_HOME}/bin"
        "${PCB_REPO_ROOT}/cmake-build-debug/Runtime/App/pcb_go_stage/bin"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/pcb_go_stage/bin"
        "${PCB_REPO_ROOT}/build/cmake/Runtime/App/pcb_go_stage/bin"
    NO_DEFAULT_PATH
)
if(NOT PCB_GO_EXE)
    file(GLOB _pcb_go_cache
        "${PCB_REPO_ROOT}/build/pcb_tool_cache/go/go*/bin/go"
        "${PCB_REPO_ROOT}/build/pcb_tool_cache/go/go*/bin/go.exe")
    list(LENGTH _pcb_go_cache _pcb_go_n)
    if(_pcb_go_n GREATER 0)
        list(GET _pcb_go_cache 0 PCB_GO_EXE)
    endif()
endif()
if(NOT PCB_GO_EXE)
    find_program(PCB_GO_EXE NAMES go go.exe)
endif()
if(NOT PCB_GO_EXE)
    message(FATAL_ERROR
        "build_wasm: go not found (set PCB_GO_HOME to bundled Go; system go not required)")
endif()

find_program(PCB_WASMOPT_EXE NAMES wasm-opt wasm-opt.exe
    HINTS
        ENV WASMOPT
        ENV PCB_BINARYEN_HOME
        "$ENV{PCB_BINARYEN_HOME}/bin"
        "${PCB_REPO_ROOT}/cmake-build-debug/Runtime/App/pcb_binaryen_stage/bin"
        "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/pcb_binaryen_stage/bin"
)

if(PCB_WASI_TARGET STREQUAL "wasip2")
    find_program(PCB_WASM_TOOLS_EXE NAMES wasm-tools wasm-tools.exe
        HINTS
            ENV PCB_WASM_TOOLS_HOME
            "$ENV{PCB_WASM_TOOLS_HOME}"
            "${PCB_REPO_ROOT}/cmake-build-debug/Runtime/App/pcb_wasm_tools_stage"
            "${PCB_REPO_ROOT}/cmake-build-release/Runtime/App/pcb_wasm_tools_stage"
            "${PCB_REPO_ROOT}/build/pcb_tool_cache/wasm-tools/wasm-tools-1.263.0-aarch64-macos"
            "${PCB_REPO_ROOT}/build/pcb_tool_cache/wasm-tools/wasm-tools-1.263.0-x86_64-macos"
    )
    if(NOT PCB_WASM_TOOLS_EXE)
        file(GLOB _wt_cache
            "${PCB_REPO_ROOT}/build/pcb_tool_cache/wasm-tools/*/wasm-tools"
            "${PCB_REPO_ROOT}/build/pcb_tool_cache/wasm-tools/*/wasm-tools.exe")
        list(LENGTH _wt_cache _wt_n)
        if(_wt_n GREATER 0)
            list(GET _wt_cache 0 PCB_WASM_TOOLS_EXE)
        endif()
    endif()
    if(NOT PCB_WASM_TOOLS_EXE)
        message(FATAL_ERROR
            "build_wasm: wasm-tools not found (wasip2 needs it; set PCB_WASM_TOOLS_HOME)")
    endif()
endif()

# --- 临时工作区（script 模式无可靠 BINARY_DIR，固定落到插件 .cache）---
string(RANDOM LENGTH 8 _rnd)
set(_tmp "${PCB_RULER_DIR}/.cache/ruler_wasm_${_rnd}")
set(_slim "${_tmp}/hqeda")
set(_work "${_tmp}/work")
file(REMOVE_RECURSE "${_tmp}")
file(MAKE_DIRECTORY "${_slim}")
file(MAKE_DIRECTORY "${_work}")

file(COPY "${_sdk_src}/" DESTINATION "${_slim}"
    PATTERN "samples" EXCLUDE
    PATTERN "cmd" EXCLUDE
    PATTERN "backups" EXCLUDE
)
foreach(_drop IN ITEMS hqeda_api_gen.go hqeda_client.go hqeda_ipc.go IPC_client.go)
    file(REMOVE "${_slim}/${_drop}")
endforeach()
# 始终 pin cm：go mod tidy 会扫 witbridge 源（即便本靶未开 -tags）；
# @latest(v0.7+) 已挪包路径，不 pin 则 wasip1/wasip2 tidy 均失败。
file(WRITE "${_slim}/go.mod"
"module github.com/Huaqiu-Electronics/hqpcb-go-sdk

go 1.22.0

require go.bytecodealliance.org/cm v0.2.2
")
file(REMOVE "${_slim}/go.sum")

file(COPY "${PCB_RULER_DIR}/main.go" DESTINATION "${_work}")
if(PCB_WASI_WITBRIDGE)
    file(COPY "${PCB_REPO_ROOT}/sdk/wit/" DESTINATION "${_work}/wit")
    file(WRITE "${_work}/wasip2-hqpcb.json"
"{
	\"inherits\": [\"wasip2\"],
	\"wit-package\": \"./wit\",
	\"wit-world\": \"plugin\"
}
")
endif()
# replace 路径统一正斜杠，避免 Windows go.mod 解析问题。
file(TO_CMAKE_PATH "${_slim}" _slim_mod)
string(REPLACE "\\" "/" _slim_mod "${_slim_mod}")
file(WRITE "${_work}/go.mod"
"module github.com/Huaqiu-Electronics/pcb-v5-builtin-ruler

go 1.22.0

require github.com/Huaqiu-Electronics/hqpcb-go-sdk v0.0.0

replace github.com/Huaqiu-Electronics/hqpcb-go-sdk => ${_slim_mod}
")

# 子进程环境：TINYGOROOT + 捆绑 GOROOT；GOTOOLCHAIN=local 禁止拉网换 toolchain。
set(ENV{TINYGOROOT} "${_tg_root}")
set(ENV{TINYGO_ROOT} "${_tg_root}")
set(ENV{GOTOOLCHAIN} "local")
get_filename_component(_go_bin "${PCB_GO_EXE}" DIRECTORY)
get_filename_component(_goroot "${_go_bin}" DIRECTORY)
set(ENV{GOROOT} "${_goroot}")
if(NOT DEFINED ENV{GOPROXY} OR "$ENV{GOPROXY}" STREQUAL "")
    set(ENV{GOPROXY} "https://goproxy.cn,direct")
endif()
if(NOT DEFINED ENV{GOSUMDB} OR "$ENV{GOSUMDB}" STREQUAL "")
    set(ENV{GOSUMDB} "sum.golang.google.cn")
endif()

get_filename_component(_tg_path_bin "${PCB_TINYGO_EXE}" DIRECTORY)
if(WIN32)
    set(ENV{Path} "${_tg_path_bin};${_go_bin};$ENV{Path}")
    if(PCB_WASMOPT_EXE)
        get_filename_component(_wo_bin "${PCB_WASMOPT_EXE}" DIRECTORY)
        set(ENV{Path} "${_wo_bin};$ENV{Path}")
    endif()
    if(PCB_WASM_TOOLS_EXE)
        get_filename_component(_wt_bin "${PCB_WASM_TOOLS_EXE}" DIRECTORY)
        set(ENV{Path} "${_wt_bin};$ENV{Path}")
    endif()
else()
    set(ENV{PATH} "${_tg_path_bin}:${_go_bin}:$ENV{PATH}")
    if(PCB_WASMOPT_EXE)
        get_filename_component(_wo_bin "${PCB_WASMOPT_EXE}" DIRECTORY)
        set(ENV{PATH} "${_wo_bin}:$ENV{PATH}")
    endif()
    if(PCB_WASM_TOOLS_EXE)
        get_filename_component(_wt_bin "${PCB_WASM_TOOLS_EXE}" DIRECTORY)
        set(ENV{PATH} "${_wt_bin}:$ENV{PATH}")
    endif()
endif()

execute_process(
    COMMAND "${PCB_GO_EXE}" mod tidy
    WORKING_DIRECTORY "${_work}"
    RESULT_VARIABLE _rc
    ERROR_VARIABLE _err
    OUTPUT_VARIABLE _out_txt
)
if(NOT _rc EQUAL 0)
    file(REMOVE_RECURSE "${_tmp}")
    message(FATAL_ERROR "build_wasm: go mod tidy failed:\n${_err}${_out_txt}")
endif()

set(_tinygo_cmd "${PCB_TINYGO_EXE}" build)
if(PCB_WASI_WITBRIDGE)
    list(APPEND _tinygo_cmd -tags witbridge -target=./wasip2-hqpcb.json)
else()
    list(APPEND _tinygo_cmd -target=${PCB_WASI_TARGET})
endif()
list(APPEND _tinygo_cmd -opt=z -no-debug -o "${_out_raw}" .)
execute_process(
    COMMAND ${_tinygo_cmd}
    WORKING_DIRECTORY "${_work}"
    RESULT_VARIABLE _rc
    ERROR_VARIABLE _err
    OUTPUT_VARIABLE _out_txt
)
if(NOT _rc EQUAL 0)
    file(REMOVE_RECURSE "${_tmp}")
    message(FATAL_ERROR "build_wasm: tinygo build failed:\n${_err}${_out_txt}")
endif()

# wasip2 组件勿跑 wasm-opt；wasip1 继续 -Oz 瘦身。
if(PCB_WASI_TARGET STREQUAL "wasip2")
    file(RENAME "${_out_raw}" "${_out}")
elseif(PCB_WASMOPT_EXE AND EXISTS "${PCB_WASMOPT_EXE}")
    execute_process(
        COMMAND "${PCB_WASMOPT_EXE}" -Oz --strip-debug --strip-dwarf --strip-producers
                -o "${_out}" "${_out_raw}"
        RESULT_VARIABLE _rc
        ERROR_VARIABLE _err
        OUTPUT_VARIABLE _out_txt
    )
    file(REMOVE "${_out_raw}")
    if(NOT _rc EQUAL 0)
        file(REMOVE_RECURSE "${_tmp}")
        message(FATAL_ERROR "build_wasm: wasm-opt failed:\n${_err}${_out_txt}")
    endif()
else()
    file(RENAME "${_out_raw}" "${_out}")
    message(WARNING "build_wasm: wasm-opt missing; shipped unoptimized tinygo output")
endif()

file(SIZE "${_out}" _bytes)
file(REMOVE_RECURSE "${_tmp}")
message(STATUS "build_wasm: ok ${_bytes} bytes → ${_out}")
