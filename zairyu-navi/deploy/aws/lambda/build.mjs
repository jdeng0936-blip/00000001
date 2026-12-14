// 把 deploy/aws/lambda/<名字>/ 下的源码打成 Lambda 用的 zip（deploy/aws/lambda/<名字>.zip），Terraform 直接用这个文件
// （filename、source_code_hash，deploy/aws/modules/zairyu/backup_lag.tf、probe.tf）。
// zip 和源码一起提交：从一个新的 clone 直接 terraform apply 就行，不用先跑这个、不用多一个 archive 的 provider。
// 打出来的每个字节都是定的（文件按名字排、不压缩、时间固定成 1980-01-01、权限 644），同样的源码在哪台机器上打都一样，
// 所以 test/deploy-aws-lambda.test.js 能查“提交的 zip 就是现在的源码打出来的”（改了源码忘了打包，npm test 就红）。
// 用法：node deploy/aws/lambda/build.mjs          重新打包
//       node deploy/aws/lambda/build.mjs --check  只核对，不一样时退出码 1
// 只用 Node 自带的（zlib.crc32 要 Node 22.2 以上；package.json 要求 22.12 以上）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const FUNCTIONS = ['backup-lag', 'uptime-probe'];

// 一个不压缩（STORE）的 zip：files 是 [[名字, Buffer]]
export function zipStore(files) {
  const DOS_TIME = 0, DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01 00:00
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, data] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const n = Buffer.from(name, 'utf8'), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26); lh.writeUInt16LE(0, 28);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10);
    ch.writeUInt16LE(DOS_TIME, 12); ch.writeUInt16LE(DOS_DATE, 14); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28);
    ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32); ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); centrals.push(ch, n);
    offset += lh.length + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// 一个函数的包：目录里的 .mjs（不含子目录）
export function buildOne(name, dir = HERE) {
  const src = path.join(dir, name);
  const files = fs.readdirSync(src).filter((f) => f.endsWith('.mjs')).map((f) => [f, fs.readFileSync(path.join(src, f))]);
  if (!files.some(([f]) => f === 'index.mjs')) throw new Error(name + ' 里没有 index.mjs');
  return zipStore(files);
}

export const zipPath = (name, dir = HERE) => path.join(dir, name + '.zip');

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes('--check');
  let bad = 0;
  for (const name of FUNCTIONS) {
    const want = buildOne(name), file = zipPath(name);
    const have = fs.existsSync(file) ? fs.readFileSync(file) : null;
    if (check) {
      if (!have || !have.equals(want)) { bad++; console.error(name + '.zip 和源码对不上：跑 node deploy/aws/lambda/build.mjs 重新打包'); }
    } else if (!have || !have.equals(want)) { fs.writeFileSync(file, want); console.log('打包了 ' + path.relative(process.cwd(), file) + '（' + want.length + ' 字节）'); }
    else console.log(name + '.zip 没变');
  }
  process.exit(bad ? 1 : 0);
}
