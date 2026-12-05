// Render an SVG to a square PNG with a transparent background, using AppKit's own SVG support.
// Usage: swift scripts/render-icon.swift <in.svg> <out.png> <pixels>
// (qlmanage thumbnails are opaque, which leaves a white box around the icon in the Dock.)
import AppKit

let args = CommandLine.arguments
guard args.count == 4, let px = Int(args[3]), px > 0 else {
  fputs("usage: render-icon.swift <in.svg> <out.png> <pixels>\n", stderr)
  exit(2)
}
guard let image = NSImage(contentsOf: URL(fileURLWithPath: args[1])) else {
  fputs("cannot load \(args[1])\n", stderr)
  exit(1)
}
guard let rep = NSBitmapImageRep(
  bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4,
  hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
else { exit(1) }
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
NSColor.clear.set()
NSRect(x: 0, y: 0, width: px, height: px).fill()
image.draw(in: NSRect(x: 0, y: 0, width: px, height: px))
NSGraphicsContext.restoreGraphicsState()
guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
do { try png.write(to: URL(fileURLWithPath: args[2])) } catch {
  fputs("cannot write \(args[2]): \(error)\n", stderr)
  exit(1)
}
