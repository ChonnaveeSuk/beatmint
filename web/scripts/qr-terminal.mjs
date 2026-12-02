// Prints a QR code for the given text in the terminal: `node scripts/qr-terminal.mjs <url>`.
// Black on white whatever the terminal's colours are, two rows of the code per line of text.
import qrcode from 'qrcode-generator'

const text = process.argv[2]
if (!text) {
  console.error('usage: node scripts/qr-terminal.mjs <text>')
  process.exit(1)
}
const qr = qrcode(0, 'M')
qr.addData(text)
qr.make()
const size = qr.getModuleCount()
const quiet = 2
const dark = (row, column) => row >= 0 && column >= 0 && row < size && column < size && qr.isDark(row, column)
const lines = []
for (let row = -quiet; row < size + quiet; row += 2) {
  let line = ''
  for (let column = -quiet; column < size + quiet; column++) {
    const top = dark(row, column)
    const bottom = dark(row + 1, column)
    line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
  }
  lines.push(`\x1b[47m\x1b[30m${line}\x1b[0m`)
}
console.log(lines.join('\n'))
