import AppKit
import Foundation

let output = URL(fileURLWithPath: CommandLine.arguments[1])
let temp = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".iconset")
try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: temp) }
for (name, pixels) in [("icon_16x16",16), ("icon_16x16@2x",32), ("icon_32x32",32), ("icon_32x32@2x",64), ("icon_128x128",128), ("icon_128x128@2x",256), ("icon_256x256",256), ("icon_256x256@2x",512), ("icon_512x512",512), ("icon_512x512@2x",1024)] {
    let image = NSImage(size: NSSize(width: pixels, height: pixels))
    image.lockFocus(); let scale = CGFloat(pixels) / 1024
    let rect = NSRect(x: 40*scale, y: 40*scale, width: 944*scale, height: 944*scale)
    let shape = NSBezierPath(roundedRect: rect, xRadius: 220*scale, yRadius: 220*scale)
    NSColor(calibratedRed: 18/255, green: 18/255, blue: 26/255, alpha: 1).setFill(); shape.fill()
    NSGraphicsContext.saveGraphicsState(); shape.addClip()
    let colors = [NSColor(calibratedRed: 0.36, green: 0.25, blue: 0.85, alpha: 0.65), NSColor.clear] as NSArray
    let gradient = NSGradient(colors: colors as! [NSColor])!
    gradient.draw(fromCenter: NSPoint(x: 500*scale, y: 560*scale), radius: 0, toCenter: NSPoint(x: 500*scale, y: 560*scale), radius: 500*scale, options: [.drawsAfterEndingLocation])
    NSGraphicsContext.restoreGraphicsState()
    let path = NSBezierPath(); path.lineWidth = 55*scale; path.lineCapStyle = .square; path.lineJoinStyle = .miter
    for (x, bottom) in [(5.0,20.0), (10.0,15.0), (15.0,10.0)] {
        path.move(to: NSPoint(x: (CGFloat(x)-12)*38*scale+512*scale, y: (20-4)*38*scale+200*scale)); path.line(to: NSPoint(x: (CGFloat(x)-12)*38*scale+512*scale, y: (20-CGFloat(bottom))*38*scale+200*scale)); path.line(to: NSPoint(x: (19-12)*38*scale+512*scale, y: (20-CGFloat(bottom))*38*scale+200*scale))
    }; NSColor.white.setStroke(); path.stroke(); image.unlockFocus()
    let bitmap = NSBitmapImageRep(data: image.tiffRepresentation!)!
    try bitmap.representation(using: .png, properties: [:])!.write(to: temp.appendingPathComponent(name + ".png"))
}
let process = Process(); process.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil"); process.arguments = ["-c", "icns", temp.path, "-o", output.path]; try process.run(); process.waitUntilExit(); if process.terminationStatus != 0 { exit(process.terminationStatus) }
