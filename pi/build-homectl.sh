#!/bin/sh
# Pi Zero (ARMv6) 向けの homectl の CLI (aircon・lamp など家電ごと) をまとめてビルドする。
#
#   mise run pi:homectl [homectl のリポジトリ]     # 既定は ~/ghq/github.com/gw31415/homectl
#   → <repo>/dist/linux-armv6/homectl-* (どれも 1 バイナリ)
#   mise run pi:apply --data homectl_dist=<repo>/dist/linux-armv6
#
# 印刷込みの printer だけは、MuPDF (C、AGPL-3.0) を cgo で静的リンクする。MuPDF は homectl のリポジトリに
# 入れない方針なので、ここで版を決めて取ってきて (sha256 で確かめる)、zig で ARMv6 + musl 向けにビルドし、
# homectl の `make pi-mupdf` に渡す。ビルドした MuPDF は ~/.cache/wakepi/ に残し、2 回目からは使い回す。
# Pi には何も足さない (mupdf-tools などの apt は要らない)。
set -eu

REPO=${1:-$HOME/ghq/github.com/gw31415/homectl}
MUPDF_VERSION=1.26.10
MUPDF_SHA256=1653f35bd8fbd970f05523efdc7f86e41e9728e2564a3295296e03cf59a51437
ZIG_VERSION=0.14.1
TARGET="-target arm-linux-musleabihf -mcpu=arm1176jzf_s"
# 日本語 (CJK の基本のフォント) は残し、ほかの言語の追加フォント・JavaScript などは外して小さくする
XCFLAGS="-DTOFU_CJK_EXT -DTOFU_EMOJI -DTOFU_HISTORIC -DTOFU_SYMBOL -DTOFU_SIL -DFZ_ENABLE_JS=0 -DFZ_ENABLE_OCR_OUTPUT=0 -DFZ_ENABLE_DOCX_OUTPUT=0 -DFZ_ENABLE_ODT_OUTPUT=0 -DFZ_ENABLE_BARCODE=0"

CACHE=${XDG_CACHE_HOME:-$HOME/.cache}/wakepi
SRC=$CACHE/mupdf-$MUPDF_VERSION-source
TARBALL=$CACHE/mupdf-$MUPDF_VERSION-source.tar.gz
mkdir -p "$CACHE"

ZIG=$(mise where "zig@$ZIG_VERSION" 2>/dev/null || true)
if [ -z "$ZIG" ]; then
	mise install "zig@$ZIG_VERSION"
	ZIG=$(mise where "zig@$ZIG_VERSION")
fi
ZIG=$ZIG/zig

if [ ! -f "$TARBALL" ]; then
	echo "MuPDF $MUPDF_VERSION を取ってくる" >&2
	curl -fL --proto '=https' -o "$TARBALL.part" "https://mupdf.com/downloads/archive/mupdf-$MUPDF_VERSION-source.tar.gz"
	mv "$TARBALL.part" "$TARBALL"
fi
echo "$MUPDF_SHA256  $TARBALL" | shasum -a 256 -c - >/dev/null || {
	echo "$TARBALL の sha256 が合わない。消してもう一度" >&2
	exit 1
}

STAMP="$SRC/build/release/.wakepi-$(printf '%s %s %s' "$ZIG_VERSION" "$TARGET" "$XCFLAGS" | shasum -a 256 | cut -c1-16)"
if [ ! -f "$STAMP" ]; then
	rm -rf "$SRC"
	tar -xzf "$TARBALL" -C "$CACHE"
	echo "MuPDF を ARMv6 向けにビルドする (Mac で 1〜2 分)" >&2
	make -C "$SRC" -j"$(sysctl -n hw.ncpu 2>/dev/null || nproc)" libs OS=Linux build=release \
		HAVE_X11=no HAVE_GLUT=no HAVE_CURL=no HAVE_LIBCRYPTO=no HAVE_TESSERACT=no HAVE_LEPTONICA=no HAVE_OBJCOPY=no \
		CC="$ZIG cc $TARGET" CXX="$ZIG c++ $TARGET" AR="$ZIG ar" XCFLAGS="$XCFLAGS" >"$CACHE/mupdf-build.log" 2>&1 || {
		tail -20 "$CACHE/mupdf-build.log" >&2
		exit 1
	}
	touch "$STAMP"
fi

rm -rf "$REPO/dist/linux-armv6"
make -C "$REPO" pi
make -C "$REPO" pi-mupdf MUPDF="$SRC" ZIG="$ZIG"
echo "$REPO/dist/linux-armv6"
