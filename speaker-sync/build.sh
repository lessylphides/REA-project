#!/bin/zsh
# SpeakerSync.app 을 build/ 에 만든다.
set -euo pipefail
cd "${0:A:h}"
# 인텔 맥과 애플 실리콘 맥 모두에서 돌도록 두 가지를 함께 넣는다.
ARCHS=(--arch arm64 --arch x86_64)
swift build -c release --product SpeakerSync $ARCHS
BIN=$(swift build -c release --product SpeakerSync $ARCHS --show-bin-path)
APP=build/SpeakerSync.app
rm -rf $APP
mkdir -p $APP/Contents/MacOS
cp Info.plist $APP/Contents/Info.plist
cp $BIN/SpeakerSync $APP/Contents/MacOS/SpeakerSync
codesign --force --sign - $APP
echo "완료: $PWD/$APP"
