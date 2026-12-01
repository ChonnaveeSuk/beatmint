import qrcode from 'qrcode-generator'

/** The dark modules of a QR code as one SVG path, on a grid of `size` × `size` cells. */
export function qrPath(text: string): { size: number; path: string } {
  // Type 0 picks the smallest version that fits; level M survives a projector and a shaky phone.
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const size = qr.getModuleCount()
  let path = ''
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (qr.isDark(row, column)) path += `M${column} ${row}h1v1h-1z`
    }
  }
  return { size, path }
}

/** The code as rows of cells, true where dark, for drawing onto a canvas. */
export function qrModules(text: string): boolean[][] {
  const qr = qrcode(0, 'M')
  qr.addData(text)
  qr.make()
  const size = qr.getModuleCount()
  return Array.from({ length: size }, (_, row) => Array.from({ length: size }, (_, column) => qr.isDark(row, column)))
}
