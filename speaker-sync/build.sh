#!/bin/zsh
# SpeakerSync.app 을 build/ 에 만든다.
set -euo pipefail
cd "${0:A:h}"
# 인텔 맥과 애플 실리콘 맥 모두에서 돌도록 두 가지를 함께 넣는다.
# (`--arch`를 두 개 주는 방식은 Package.swift의 언어 모드 설정과 충돌해서, 따로 빌드해 합친다.)
BINS=()
for ARCH in arm64 x86_64; do
    swift build -c release --product SpeakerSync --triple $ARCH-apple-macosx
    BINS+=("$(swift build -c release --product SpeakerSync --triple $ARCH-apple-macosx --show-bin-path)/SpeakerSync")
done
APP=build/SpeakerSync.app
rm -rf $APP
mkdir -p $APP/Contents/MacOS
cp Info.plist $APP/Contents/Info.plist
lipo -create $BINS -output $APP/Contents/MacOS/SpeakerSync
codesign --force --sign - $APP
echo "완료: $PWD/$APP"
