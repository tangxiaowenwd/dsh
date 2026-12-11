"""生成桌面程序图标：圆角方块 + 流水线节点，输出多尺寸 ICO（PNG 压缩条目）。
不依赖第三方库，纯标准库手写 PNG/ICO。
"""
import struct, zlib, os

SS = 4  # 超采样倍数


def lerp(a, b, t):
    return a + (b - a) * t


def render(size):
    """返回 size*size*4 的 RGBA bytes。"""
    n = size * SS
    px = [[(0, 0, 0, 0)] * n for _ in range(n)]

    # 圆角矩形几何（相对坐标 0..1）
    margin = 0.045
    radius = 0.22
    x0, y0 = margin, margin
    x1, y1 = 1 - margin, 1 - margin

    def inside_round_rect(u, v):
        if u < x0 or u > x1 or v < y0 or v > y1:
            return False
        rx = min(max(u, x0 + radius), x1 - radius)
        ry = min(max(v, y0 + radius), y1 - radius)
        return (u - rx) ** 2 + (v - ry) ** 2 <= radius ** 2

    def in_disc(u, v, cx, cy, r):
        return (u - cx) ** 2 + (v - cy) ** 2 <= r * r

    def in_bar(u, v, ax, ay, bx, by, half):
        # 线段带宽度（水平/垂直线段足够用）
        if ax == bx:
            return abs(u - ax) <= half and min(ay, by) <= v <= max(ay, by)
        return abs(v - ay) <= half and min(ax, bx) <= u <= max(ax, bx)

    def in_round_bar(u, v, lx, rx_, cy, h, r):
        if u < lx - r or u > rx_ + r or abs(v - cy) > h / 2:
            return False
        if lx <= u <= rx_:
            return True
        cx = lx if u < lx else rx_
        return (u - cx) ** 2 + (v - cy) ** 2 <= r * r

    for iy in range(n):
        v = (iy + 0.5) / n
        for ix in range(n):
            u = (ix + 0.5) / n
            if not inside_round_rect(u, v):
                continue
            # 背景对角渐变
            t = (u + v) / 2
            r = int(lerp(0x3D, 0x7C, t))
            g = int(lerp(0x7B, 0x5C, t))
            b = int(lerp(0xF6, 0xE0, t))
            px[iy][ix] = (r, g, b, 255)

    # 前景：左侧三个节点 + 连线 + 右侧三条任务条
    nodes = [(0.315, 0.285), (0.315, 0.5), (0.315, 0.715)]
    for iy in range(n):
        v = (iy + 0.5) / n
        for ix in range(n):
            u = (ix + 0.5) / n
            if px[iy][ix][3] == 0:
                continue
            white = False
            for (cx, cy) in nodes:
                if in_disc(u, v, cx, cy, 0.062):
                    white = True
            if not white and (in_bar(u, v, 0.315, 0.347, 0.315, 0.438, 0.018)
                              or in_bar(u, v, 0.315, 0.562, 0.315, 0.653, 0.018)):
                white = True
            if not white:
                for cy in (0.285, 0.5, 0.715):
                    if in_round_bar(u, v, 0.44, 0.70, cy, 0.072, 0.036):
                        white = True
            if white:
                px[iy][ix] = (255, 255, 255, 255)

    # 下采样（box filter）
    out = bytearray()
    for y in range(size):
        for x in range(size):
            rs = gs = bs = as_ = 0
            for dy in range(SS):
                row = px[y * SS + dy]
                for dx in range(SS):
                    r, g, b, a = row[x * SS + dx]
                    rs += r * a; gs += g * a; bs += b * a; as_ += a
            if as_ == 0:
                out += bytes((0, 0, 0, 0))
            else:
                out += bytes((rs // as_, gs // as_, bs // as_, as_ // (SS * SS)))
    return bytes(out)


def png_bytes(size, rgba):
    raw = bytearray()
    stride = size * 4
    for y in range(size):
        raw.append(0)  # filter type 0
        raw += rgba[y * stride:(y + 1) * stride]

    def chunk(tag, data):
        c = struct.pack('>I', len(data)) + tag + data
        return c + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr)
            + chunk(b'IDAT', zlib.compress(bytes(raw), 9)) + chunk(b'IEND', b''))


sizes = [256, 128, 64, 48, 32, 16]
images = []
for s in sizes:
    images.append((s, png_bytes(s, render(s))))
    print('rendered', s)

ico = struct.pack('<HHH', 0, 1, len(images))
offset = 6 + 16 * len(images)
entries = b''
blobs = b''
for s, data in images:
    d = 0 if s >= 256 else s
    entries += struct.pack('<BBBBHHII', d, d, 0, 0, 1, 32, len(data), offset)
    offset += len(data)
    blobs += data

out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'icon.ico')
open(out_path, 'wb').write(ico + entries + blobs)
print('wrote', out_path, os.path.getsize(out_path), 'bytes')
