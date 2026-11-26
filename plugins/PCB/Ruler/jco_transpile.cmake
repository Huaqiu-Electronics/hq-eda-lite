# @file jco_transpile.cmake
# @brief 跨平台：plugin.wasip2.wasm → jco/（页内 M6 Worker）。不依赖 bash。
# 用法：
#   cmake -DPCB_RULER_DIR=... [-DPCB_NPM_EXE=...] -P jco_transpile.cmake
#
# 需要：PATH / PCB_NPM_EXE 上的 npm；已存在 plugin.wasip2.wasm。

cmake_minimum_required(VERSION 3.16)

if(NOT PCB_RULER_DIR)
    message(FATAL_ERROR "jco_transpile: PCB_RULER_DIR required")
endif()
if(NOT EXISTS "${PCB_RULER_DIR}/plugin.wasip2.wasm")
    message(FATAL_ERROR
        "jco_transpile: missing ${PCB_RULER_DIR}/plugin.wasip2.wasm (build wasip2 first)")
endif()

set(_npm "")
if(PCB_NPM_EXE)
    set(_npm "${PCB_NPM_EXE}")
elseif(DEFINED ENV{PCB_NPM_EXE} AND NOT "$ENV{PCB_NPM_EXE}" STREQUAL "")
    set(_npm "$ENV{PCB_NPM_EXE}")
else()
    # Windows：必须优先 npm.cmd / npm.exe。PATH 上的无扩展名 npm 是 sh 脚本，
    # execute_process(CreateProcess) 无法启动 → rc≠0 且 stderr 为空。
    if(WIN32)
        find_program(_npm NAMES npm.cmd npm.exe
            HINTS
                ENV PCB_NPM_HOME
                "$ENV{PCB_NPM_HOME}"
                "${PCB_RULER_DIR}/../../../../cmake-build-release/Runtime/App/pcb_node_stage"
                "${PCB_RULER_DIR}/../../../../cmake-build-release/Runtime/App/node/x86_64"
                "$ENV{ProgramFiles}/nodejs"
                "$ENV{LOCALAPPDATA}/Programs/node"
        )
    else()
        file(GLOB _nvm_npm "$ENV{HOME}/.nvm/versions/node/*/bin/npm")
        find_program(_npm NAMES npm
            HINTS
                ENV PCB_NPM_HOME
                "$ENV{PCB_NPM_HOME}"
                ${_nvm_npm}
                /usr/local/bin
                /opt/homebrew/bin
                /opt/homebrew/opt/node/bin
        )
    endif()
endif()
# cmake -P 时常不含交互 shell 的 PATH（nvm）；再试 where / bash -lc。
if(NOT _npm)
    if(WIN32)
        execute_process(COMMAND cmd /c where npm.cmd
            OUTPUT_VARIABLE _where_out ERROR_QUIET OUTPUT_STRIP_TRAILING_WHITESPACE)
        if(NOT _where_out)
            execute_process(COMMAND cmd /c where npm
                OUTPUT_VARIABLE _where_out ERROR_QUIET OUTPUT_STRIP_TRAILING_WHITESPACE)
        endif()
        if(_where_out)
            # 多行 where：优先 *.cmd / *.exe，跳过无扩展名 sh 包装。
            set(_npm "")
            string(REPLACE "\r\n" "\n" _where_out "${_where_out}")
            string(REPLACE ";" "\\;" _where_out "${_where_out}")
            string(REPLACE "\n" ";" _where_lines "${_where_out}")
            foreach(_cand IN LISTS _where_lines)
                string(STRIP "${_cand}" _cand)
                if(_cand STREQUAL "")
                    continue()
                endif()
                if(_cand MATCHES "\\.[cC][mM][dD]$" OR _cand MATCHES "\\.[eE][xX][eE]$")
                    set(_npm "${_cand}")
                    break()
                endif()
                if(NOT _npm)
                    set(_npm "${_cand}")
                endif()
            endforeach()
            if(_npm AND NOT _npm MATCHES "\\.[cC][mM][dD]$"
                    AND NOT _npm MATCHES "\\.[eE][xX][eE]$")
                # 仅有无扩展名 npm 时改用同目录 npm.cmd。
                get_filename_component(_npm_dir "${_npm}" DIRECTORY)
                if(EXISTS "${_npm_dir}/npm.cmd")
                    set(_npm "${_npm_dir}/npm.cmd")
                endif()
            endif()
        endif()
    else()
        execute_process(COMMAND /bin/bash -lc "command -v npm"
            OUTPUT_VARIABLE _which_out ERROR_QUIET OUTPUT_STRIP_TRAILING_WHITESPACE)
        if(_which_out)
            set(_npm "${_which_out}")
        endif()
    endif()
endif()
# find_program 失败时变量为 *-NOTFOUND，统一清空。
if(_npm MATCHES "-NOTFOUND$")
    set(_npm "")
endif()
# 无论成功与否都落 stamp，避免 CMake OUTPUT 缺失导致反复失败。
set(_stamp "${PCB_RULER_DIR}/jco/.pcb_jco.stamp")
file(MAKE_DIRECTORY "${PCB_RULER_DIR}/jco")

if(NOT _npm)
    message(WARNING
        "jco_transpile: npm not found; skip jco JS (set PCB_NPM_EXE or install Node.js)")
    file(WRITE "${_stamp}" "skipped: npm missing\n")
    return()
endif()
message(STATUS "jco_transpile: using npm=${_npm}")

set(_cache "${PCB_RULER_DIR}/.cache/jco_m6_tip")
set(_out_cache "${_cache}/out")
set(_out_pub "${PCB_RULER_DIR}/jco")
set(_wasm "${PCB_RULER_DIR}/plugin.wasip2.wasm")

file(MAKE_DIRECTORY "${_cache}")
if(NOT EXISTS "${_cache}/node_modules/@bytecodealliance/jco")
    # 直接调 npm.cmd / npm（勿再包一层 cmd /c "\"…\""，空格路径会炸）。
    execute_process(
        COMMAND "${_npm}" init -y
        WORKING_DIRECTORY "${_cache}"
        RESULT_VARIABLE _rc
        OUTPUT_VARIABLE _out
        ERROR_VARIABLE _err
    )
    if(NOT _rc EQUAL 0)
        message(WARNING "jco_transpile: npm init failed (rc=${_rc}): ${_err} ${_out}")
        file(WRITE "${_stamp}" "skipped: npm init failed\n")
        return()
    endif()
    execute_process(
        COMMAND "${_npm}" install --no-fund --no-audit @bytecodealliance/jco@1.15.0
        WORKING_DIRECTORY "${_cache}"
        RESULT_VARIABLE _rc
        OUTPUT_VARIABLE _out
        ERROR_VARIABLE _err
    )
    if(NOT _rc EQUAL 0)
        message(WARNING "jco_transpile: npm install jco failed: ${_err} ${_out}")
        file(WRITE "${_stamp}" "skipped: npm install failed\n")
        return()
    endif()
endif()

file(REMOVE_RECURSE "${_out_cache}")
file(MAKE_DIRECTORY "${_out_cache}")

# npm exec --prefix <cache> jco transpile ...
execute_process(
    COMMAND "${_npm}" exec --prefix "${_cache}" -- jco transpile
            "${_wasm}" -o "${_out_cache}" --instantiation
    WORKING_DIRECTORY "${_cache}"
    RESULT_VARIABLE _rc
    OUTPUT_VARIABLE _out
    ERROR_VARIABLE _err
)
if(NOT _rc EQUAL 0)
    # 旧 npm 无 exec：回落 npx
    if(WIN32)
        find_program(_npx NAMES npx.cmd npx.exe)
    else()
        find_program(_npx NAMES npx)
    endif()
    if(NOT _npx OR _npx MATCHES "-NOTFOUND$")
        message(WARNING "jco_transpile: jco failed and npx missing: ${_err} ${_out}")
        file(WRITE "${_stamp}" "skipped: npx missing\n")
        return()
    endif()
    execute_process(
        COMMAND "${_npx}" --prefix "${_cache}" jco transpile
                "${_wasm}" -o "${_out_cache}" --instantiation
        WORKING_DIRECTORY "${_cache}"
        RESULT_VARIABLE _rc
        OUTPUT_VARIABLE _out
        ERROR_VARIABLE _err
    )
endif()
if(NOT _rc EQUAL 0 OR NOT EXISTS "${_out_cache}/plugin.wasip2.js")
    message(WARNING "jco_transpile: transpile failed: ${_err} ${_out}")
    file(WRITE "${_stamp}" "skipped: transpile failed\n")
    return()
endif()

file(REMOVE_RECURSE "${_out_pub}")
file(MAKE_DIRECTORY "${_out_pub}")
file(COPY "${_out_cache}/" DESTINATION "${_out_pub}")
file(WRITE "${_stamp}" "ok\n")
message(STATUS "jco_transpile: wrote ${_out_pub} (page auto wasip2 when jco/plugin.wasip2.js present)")
