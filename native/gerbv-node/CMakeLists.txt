cmake_minimum_required(VERSION 3.16)
project(gerbv_node LANGUAGES C CXX)

set(GERBV_SRC "${CMAKE_CURRENT_SOURCE_DIR}/../gerbv/src")
set(NODE_ADDON_DIR "${CMAKE_CURRENT_SOURCE_DIR}")

# glib-2.0：Unix 用 pkg-config；Windows 优先 vcpkg / CMAKE_PREFIX_PATH
find_package(PkgConfig)
if(PkgConfig_FOUND)
  pkg_check_modules(GLIB IMPORTED_TARGET glib-2.0)
endif()
if(NOT TARGET PkgConfig::GLIB)
  find_package(unofficial-glib CONFIG QUIET)
  if(TARGET unofficial::glib::glib)
    add_library(PkgConfig::GLIB INTERFACE IMPORTED)
    set_target_properties(PkgConfig::GLIB PROPERTIES
      INTERFACE_LINK_LIBRARIES "unofficial::glib::glib")
  else()
    find_path(GLIB_INCLUDE_DIR glib.h PATH_SUFFIXES glib-2.0)
    find_path(GLIBCONFIG_INCLUDE_DIR glibconfig.h
      PATH_SUFFIXES glib-2.0/include lib/glib-2.0/include)
    find_library(GLIB_LIBRARY NAMES glib-2.0 glib)
    if(NOT GLIB_INCLUDE_DIR OR NOT GLIB_LIBRARY)
      message(FATAL_ERROR
        "glib-2.0 not found. Install via brew/apt, or vcpkg install glib:x64-windows "
        "and pass -DCMAKE_TOOLCHAIN_FILE=<vcpkg>/scripts/buildsystems/vcpkg.cmake")
    endif()
    add_library(PkgConfig::GLIB INTERFACE IMPORTED)
    set_target_properties(PkgConfig::GLIB PROPERTIES
      INTERFACE_INCLUDE_DIRECTORIES "${GLIB_INCLUDE_DIR};${GLIBCONFIG_INCLUDE_DIR}"
      INTERFACE_LINK_LIBRARIES "${GLIB_LIBRARY}")
  endif()
endif()

# Node 头：-DCMAKE_JS_INC=… / -DNODE_INC=… / 自动探测
if(DEFINED NODE_INC AND NOT DEFINED CMAKE_JS_INC)
  set(CMAKE_JS_INC "${NODE_INC}")
endif()
if(NOT DEFINED CMAKE_JS_INC OR CMAKE_JS_INC STREQUAL "")
  execute_process(
    COMMAND node -p "require('path').dirname(process.execPath)+'/../include/node'"
    OUTPUT_VARIABLE _node_inc
    OUTPUT_STRIP_TRAILING_WHITESPACE
  )
  if(EXISTS "${_node_inc}/node.h" OR EXISTS "${_node_inc}/node_api.h")
    set(CMAKE_JS_INC "${_node_inc}")
  else()
    execute_process(
      COMMAND node -p "require('node-api-headers').include_dir"
      OUTPUT_VARIABLE CMAKE_JS_INC
      OUTPUT_STRIP_TRAILING_WHITESPACE
      ERROR_QUIET
    )
  endif()
endif()
if(NOT EXISTS "${CMAKE_JS_INC}/node_api.h" AND NOT EXISTS "${CMAKE_JS_INC}/node.h")
  message(FATAL_ERROR "Node headers not found (CMAKE_JS_INC=${CMAKE_JS_INC})")
endif()

# node-addon-api：本包 node_modules 或 lite 根
set(_NAPI_INC "${CMAKE_CURRENT_SOURCE_DIR}/node_modules/node-addon-api")
if(NOT EXISTS "${_NAPI_INC}/napi.h")
  set(_NAPI_INC "${CMAKE_CURRENT_SOURCE_DIR}/../../node_modules/node-addon-api")
endif()
if(NOT EXISTS "${_NAPI_INC}/napi.h")
  message(FATAL_ERROR "node-addon-api missing; run npm install in native/gerbv-node")
endif()

add_library(gerbv_core STATIC
  ${GERBV_SRC}/gerb_image.c
  ${GERBV_SRC}/export-rs274x.c
  ${GERBV_SRC}/export-drill.c
  ${NODE_ADDON_DIR}/src/gerber_min.c
  ${NODE_ADDON_DIR}/src/gerbv_stubs.c
)
target_include_directories(gerbv_core PUBLIC
  ${NODE_ADDON_DIR}/include
  ${NODE_ADDON_DIR}/shim
  ${GERBV_SRC}
)
target_compile_definitions(gerbv_core PUBLIC HAVE_CONFIG_H RENDER_USING_GDK)
target_link_libraries(gerbv_core PUBLIC PkgConfig::GLIB)
if(MSVC)
  target_compile_options(gerbv_core PRIVATE /W3 /wd4100 /wd4996)
  # gerbv C 源按 UTF-8 处理，避免 MSVC 本地代码页告警
  target_compile_options(gerbv_core PRIVATE /utf-8)
else()
  target_compile_options(gerbv_core PRIVATE -Wno-deprecated-declarations -Wno-unused-parameter)
endif()

add_library(gerbv_node SHARED src/addon.cc)
set_target_properties(gerbv_node PROPERTIES
  PREFIX ""
  SUFFIX ".node"
  CXX_STANDARD 17
  CXX_STANDARD_REQUIRED ON
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
  ARCHIVE_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}"
)
# 多配置生成器（VS）也落到 build/ 根，便于 pack-prebuild
foreach(_cfg Debug Release RelWithDebInfo MinSizeRel)
  set_target_properties(gerbv_node PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_BINARY_DIR}"
    LIBRARY_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_BINARY_DIR}"
    ARCHIVE_OUTPUT_DIRECTORY_${_cfg} "${CMAKE_BINARY_DIR}"
  )
endforeach()

target_include_directories(gerbv_node PRIVATE
  ${CMAKE_JS_INC}
  ${NODE_ADDON_DIR}/include
  ${NODE_ADDON_DIR}/shim
  ${GERBV_SRC}
  ${_NAPI_INC}
)
target_compile_definitions(gerbv_node PRIVATE NAPI_VERSION=8 HAVE_CONFIG_H RENDER_USING_GDK)
target_link_libraries(gerbv_node PRIVATE gerbv_core)
if(APPLE)
  target_link_options(gerbv_node PRIVATE -undefined dynamic_lookup)
elseif(WIN32)
  # Node 在 Windows 延迟加载；链接 delayimp 无特别需要，符号由宿主提供
  target_compile_definitions(gerbv_node PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
endif()

install(TARGETS gerbv_node LIBRARY DESTINATION . RUNTIME DESTINATION .)
