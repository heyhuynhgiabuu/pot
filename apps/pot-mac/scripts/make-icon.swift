#!/usr/bin/env swift
// Deterministic AppIcon.iconset generator matching Pot's warm canvas + dark ink disc + π mark (mirrors scripts/pwa-icons.ts).
import AppKit

guard CommandLine.arguments.count == 2 else {
	FileHandle.standardError.write(Data("usage: make-icon.swift <out.iconset>\n".utf8))
	exit(1)
}

let outDir = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)

let specs: [(name: String, pixels: Int)] = [
	("icon_16x16.png", 16),
	("icon_16x16@2x.png", 32),
	("icon_32x32.png", 32),
	("icon_32x32@2x.png", 64),
	("icon_128x128.png", 128),
	("icon_128x128@2x.png", 256),
	("icon_256x256.png", 256),
	("icon_256x256@2x.png", 512),
	("icon_512x512.png", 512),
	("icon_512x512@2x.png", 1024),
]

let canvas = NSColor(srgbRed: 0.9608, green: 0.9569, blue: 0.9490, alpha: 1.0) // #f5f4f2
let ink = NSColor(srgbRed: 0.0941, green: 0.0902, blue: 0.0863, alpha: 1.0) // #181716

for spec in specs {
	let s = CGFloat(spec.pixels)
	let rep = NSBitmapImageRep(
		bitmapDataPlanes: nil,
		pixelsWide: spec.pixels,
		pixelsHigh: spec.pixels,
		bitsPerSample: 8,
		samplesPerPixel: 4,
		hasAlpha: true,
		isPlanar: false,
		colorSpaceName: .deviceRGB,
		bytesPerRow: 0,
		bitsPerPixel: 0
	)!
	NSGraphicsContext.saveGraphicsState()
	NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

	// Rounded squircle tile matching macOS icon geometry.
	let pad = s * 0.08
	let tileRect = NSRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
	let corner = tileRect.width * 0.22
	canvas.setFill()
	NSBezierPath(roundedRect: tileRect, xRadius: corner, yRadius: corner).fill()

	let discPad = s * 0.20
	let discRect = NSRect(x: discPad, y: discPad, width: s - discPad * 2, height: s - discPad * 2)
	ink.setFill()
	NSBezierPath(ovalIn: discRect).fill()

	let fontSize = s * 0.42
	let attrs: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: fontSize, weight: .semibold),
		.foregroundColor: canvas,
	]
	let glyph = NSAttributedString(string: "π", attributes: attrs)
	let size = glyph.size()
	glyph.draw(at: NSPoint(x: (s - size.width) / 2, y: (s - size.height) / 2 + s * 0.02))

	NSGraphicsContext.restoreGraphicsState()
	let png = rep.representation(using: .png, properties: [:])!
	try png.write(to: outDir.appending(path: spec.name))
}
