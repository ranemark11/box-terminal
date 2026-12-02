# 앱 아이콘 만들기 (GitHub Actions에서 실행): 사이트 대표 이미지(피카츄 공식 그림)를 단말기 화면 색 배경 위에 얹음
# 결과: site/icons/icon-192.png, icon-512.png, maskable-512.png, apple-touch-icon.png(180), favicon-48.png
import io, urllib.request, os
from PIL import Image, ImageDraw, ImageFilter
SRC = "https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon/other/official-artwork/25.png"
art = Image.open(io.BytesIO(urllib.request.urlopen(SRC, timeout=30).read())).convert("RGBA")
art = art.crop(art.getbbox())
BG, MINT, GRID = (11, 33, 36, 255), (140, 255, 210), (120, 255, 210, 22)
os.makedirs("site/icons", exist_ok=True)

def make(size, scale, round_corner):
    S = size * 4  # 크게 그린 뒤 줄여서 부드럽게
    im = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bg = Image.new("RGBA", (S, S), BG)
    gl = Image.new("RGBA", (S, S), (0, 0, 0, 0)); g = ImageDraw.Draw(gl)
    step = S // 12
    for x in range(step, S, step): g.line([(x, 0), (x, S)], fill=GRID, width=max(1, S // 300))
    for y in range(step, S, step): g.line([(0, y), (S, y)], fill=GRID, width=max(1, S // 300))
    bg = Image.alpha_composite(bg, gl)
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    r = int(S * scale * 0.48)
    ImageDraw.Draw(glow).ellipse([S // 2 - r, S // 2 - r, S // 2 + r, S // 2 + r], fill=MINT + (70,))
    bg = Image.alpha_composite(bg, glow.filter(ImageFilter.GaussianBlur(S // 14)))
    mask = Image.new("L", (S, S), 0)
    if round_corner: ImageDraw.Draw(mask).rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 0.22), fill=255)
    else: mask = Image.new("L", (S, S), 255)
    im.paste(bg, (0, 0), mask)
    w = int(S * scale); k = w / max(art.width, art.height); a = art.resize((round(art.width * k), round(art.height * k)), Image.LANCZOS)
    im.alpha_composite(a, ((S - a.width) // 2, (S - a.height) // 2 + S // 40))
    return im.resize((size, size), Image.LANCZOS)

make(192, 0.80, True).save("site/icons/icon-192.png")
make(512, 0.80, True).save("site/icons/icon-512.png")
make(512, 0.62, False).save("site/icons/maskable-512.png")       # 안드로이드 둥근 아이콘용(가장자리 잘림 대비 작게)
make(180, 0.74, False).convert("RGB").save("site/icons/apple-touch-icon.png")  # 아이폰은 투명 없이
make(48, 0.86, True).save("site/icons/favicon-48.png")
print("ok")
