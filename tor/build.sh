#!/bin/bash
# bash tor/build.sh [work folder]: builds the ordinary tor into WebAssembly, tor.js. Needs Linux or WSL, git, python3, perl, make and node.
# Emscripten is installed into the work folder. The sources of tor are not changed: workqueue.c takes the place of one module when linking.
# sockopt.c replaces one libc function, or tor closes incoming connections. pre.js gives the page a way into tor.
set -e
D=$(cd "$(dirname "$0")" && pwd); W=${1:-$HOME/tor-wasm-build}; O=$W/out; mkdir -p $W $O/lib $O/include; cd $W
sums="d40321e3b9fadd8783e2c9d1606586592f2c65184b1c6e81d1fbe3fd586cdc59  tor-0.4.9.18.tar.gz
809c73022dfbda5dc7c6c6908cb838d59cbbace61c02f4e6b5cbf0b3c456ca03  openssl-3.5.10.tar.gz
92e6de1be9ec176428fd2367677e61ceffc2ee1cb119035037a27d346b0403bb  libevent-2.1.12-stable.tar.gz
9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23  zlib-1.3.1.tar.gz"
get() { [ -f "${1##*/}" ] || curl -fsSL -A generic-client -O "$1"; }
get https://dist.torproject.org/tor-0.4.9.18.tar.gz &
get https://github.com/openssl/openssl/releases/download/openssl-3.5.10/openssl-3.5.10.tar.gz &
get https://github.com/libevent/libevent/releases/download/release-2.1.12-stable/libevent-2.1.12-stable.tar.gz &
get https://github.com/madler/zlib/releases/download/v1.3.1/zlib-1.3.1.tar.gz &
[ -d emsdk ] || git clone -q --depth 1 https://github.com/emscripten-core/emsdk
(cd emsdk && ./emsdk install 7.0.5 && ./emsdk activate 7.0.5) > emsdk.log 2>&1
wait; echo "$sums" | sha256sum -c
. emsdk/emsdk_env.sh 2> /dev/null
for f in *.tar.gz; do tar xzf $f; done
export CFLAGS=-O3
(cd zlib-1.3.1 && emconfigure ./configure --static && make -j8 libz.a && cp libz.a $O/lib && cp zlib.h zconf.h $O/include) > zlib.log 2>&1 &
(cd libevent-2.1.12-stable && emconfigure ./configure --host=wasm32-unknown-emscripten --prefix=$O --disable-shared --disable-openssl --disable-samples --disable-libevent-regress --disable-thread-support --disable-debug-mode && emmake make -j8 && emmake make install) > libevent.log 2>&1 &
# tor asks for an OpenSSL with threads, although there are no threads here.
(cd openssl-3.5.10 && emconfigure ./Configure linux-generic32 --prefix=$O --libdir=lib no-asm threads no-shared no-module no-dso no-engine no-tests no-apps no-docs no-afalgeng no-secure-memory no-ui-console no-async --cross-compile-prefix= && sed -i 's/-pthread//g' Makefile && emmake make -j$(nproc) CROSS_COMPILE= build_libs && emmake make CROSS_COMPILE= install_dev) > openssl.log 2>&1 &
wait; ls $O/lib/{libz,libevent,libssl,libcrypto}.a > /dev/null
cd tor-0.4.9.18; export CFLAGS="-O3 -I$O/include" LDFLAGS="-L$O/lib"
(emconfigure ./configure --host=wasm32-unknown-emscripten --disable-asciidoc --disable-manpage --disable-html-manual --disable-unittests --disable-system-torrc --disable-seccomp --disable-libscrypt --disable-lzma --disable-zstd --disable-systemd --disable-gcc-hardening --disable-linker-hardening --disable-module-relay --disable-module-dirauth --disable-tool-name-check --with-openssl-dir=$O --with-libevent-dir=$O --with-zlib-dir=$O --enable-static-openssl --enable-static-libevent --enable-static-zlib && emmake make -j$(nproc)) > ../tor.log 2>&1
emcc -O3 -I. -Isrc -Isrc/ext -I$O/include -c $D/workqueue.c -o ../workqueue.o
emcc -O3 -c $D/sockopt.c -o ../sockopt.o
emcc -O3 ../workqueue.o ../sockopt.o src/app/main/tor_main.o libtor.a $O/lib/{libevent,libssl,libcrypto,libz}.a -o $D/tor.js --pre-js $D/pre.js -sASYNCIFY -sMODULARIZE -sEXPORT_NAME=createTor -sENVIRONMENT=web,worker -sINVOKE_RUN=0 -sSINGLE_FILE -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=1MB -sEXPORTED_RUNTIME_METHODS=FS,callMain -sEXIT_RUNTIME=0
ls -la $D/tor.js
