# Pot for macOS (lightweight AppKit + WKWebView shell modeled on upstream earendil-works/pi apps/p4-mac + apps/p2-mac).
CLT_FRAMEWORKS := /Library/Developer/CommandLineTools/Library/Developer/Frameworks
CLT_USRLIB := /Library/Developer/CommandLineTools/Library/Developer/usr/lib
HAS_XCODE := $(shell xcodebuild -version >/dev/null 2>&1 && echo 1 || echo 0)

ifeq ($(HAS_XCODE),1)
SWIFT_TEST_FLAGS :=
else
SWIFT_TEST_FLAGS := \
	-Xswiftc -F -Xswiftc $(CLT_FRAMEWORKS) \
	-Xlinker -F -Xlinker $(CLT_FRAMEWORKS) \
	-Xlinker -rpath -Xlinker $(CLT_FRAMEWORKS) \
	-Xlinker -rpath -Xlinker $(CLT_USRLIB)
endif

.PHONY: build run test clean

build:
	./scripts/build-app.sh

run: build
	build/Pot.app/Contents/MacOS/Pot

test:
	swift test $(SWIFT_TEST_FLAGS)

clean:
	rm -rf build .build
