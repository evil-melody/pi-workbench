import fs from 'fs';
const file = process.argv[2];
const html = fs.readFileSync(file, 'utf8');
const svg = html.slice(html.indexOf('<svg'));
const re = /<path d="([^"]+)" class="(a-[a-z]+)"([^>]*)\/>/g;
let m, i = 0;
while ((m = re.exec(svg))) {
  i++;
  const [, d, cls, rest] = m;
  const label = (rest.match(/data-label="([^"]*)"/) || [])[1] || '';
  console.log(String(i).padStart(2) + ' [' + cls + '] ' + d + (label ? '  <<' + label + '>>' : ''));
}
console.log('total', i);
