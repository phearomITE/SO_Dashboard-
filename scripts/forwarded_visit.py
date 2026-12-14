"""Read capture dates from forwarded Timemark photos in the Telegram recovery job."""

import asyncio
import hashlib
import io
import re
import subprocess
import unicodedata
from datetime import date, datetime

from PIL import Image, ImageChops, ImageFilter, ImageOps

TIMEMARK = re.compile(r"time\s*mark", re.IGNORECASE)
STAMP_DATE = re.compile(r"\b(\d{1,2})[ ./-]+([a-z]{3,9}|\d{1,2})[ ./-]+(20\d{2})\b", re.IGNORECASE)
STAMP_TIME = re.compile(r"(?<![\d:])(\d{1,2})\s*:\s*(\d{2})(?!\d)(?:\s*([AP])\.?M\.?)?", re.IGNORECASE)
MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")


def parse_stamp(text: str) -> tuple[date, tuple[int, int] | None] | None:
    if not TIMEMARK.search(text):
        return None
    dates = set()
    for day, month, year in STAMP_DATE.findall(text):
        if not month.isdecimal() and month[:3].lower() not in MONTHS:
            continue
        try:
            m = int(month) if month.isdecimal() else MONTHS.index(month[:3].lower()) + 1
            dates.add(date(int(year), m, int(day)))
        except ValueError:
            continue
    if len(dates) != 1:
        return None
    times = set()
    for hour, minute, meridiem in STAMP_TIME.findall(text):
        h, m = int(hour), int(minute)
        if meridiem and 1 <= h <= 12:
            h = h % 12 + (12 if meridiem.upper() == "P" else 0)
        elif meridiem:
            continue
        if h < 24 and m < 60:
            times.add((h, m))
    return dates.pop(), next(iter(times)) if len(times) == 1 else None


def recognize(image: Image.Image, mode: str = "11") -> str:
    data = io.BytesIO()
    image.save(data, format="PNG")
    result = subprocess.run(
        ["tesseract", "stdin", "stdout", "--psm", mode, "-l", "eng"],
        input=data.getvalue(), capture_output=True, timeout=12, check=True,
    )
    return result.stdout.decode("utf-8", errors="replace")


def bright_stamp(image: Image.Image, blur: int, threshold: int) -> Image.Image:
    detail = ImageChops.subtract(image, image.filter(ImageFilter.GaussianBlur(blur)), offset=128)
    return detail.point(lambda value: 0 if value > threshold else 255)


def read_stamp(media: bytes, original: datetime, delivered: datetime) -> datetime | None:
    with Image.open(io.BytesIO(media)) as source:
        photo = ImageOps.grayscale(ImageOps.exif_transpose(source))
        w, h = photo.size

        def crop(left, top, right, bottom, scale=1):
            portion = photo.crop((round(left * w), round(top * h), round(right * w), round(bottom * h)))
            return portion.resize((portion.width * scale, portion.height * scale)) if scale > 1 else portion

        main = recognize(ImageOps.autocontrast(crop(0, .59, 1, 1, 2 if w < 1500 else 1)))
        stamp = parse_stamp(main)
        if not stamp or not stamp[1]:
            logo = TIMEMARK.search(main) or TIMEMARK.search(recognize(bright_stamp(crop(.83, .86, 1, 1, 3), 9, 147), "6"))
            if not logo:
                edge = crop(.965, .18, 1, .82, 3).rotate(-90, expand=True)
                logo = TIMEMARK.search(recognize(bright_stamp(edge, 3, 147), "6"))
            if logo:
                # Timemark offers a horizontal badge with date below it, and a large clock with date to its right.
                badge_date = recognize(bright_stamp(crop(.015, .75, .31, .81), 6, 144).resize((round(w * .59), round(h * .12))))
                beside_date = recognize(bright_stamp(crop(.19, .70, .365, .755, 3), 22, 160))
                badge = parse_stamp(f"Timemark\n{badge_date}")
                beside = parse_stamp(f"Timemark\n{beside_date}")
                if badge and (not beside or badge[0] == beside[0]):
                    clock = recognize(ImageOps.autocontrast(crop(.27, .65, .39, .73, 2)), "7")
                    stamp = parse_stamp(f"Timemark\n{badge_date}\n{clock}") or stamp
                elif beside and not badge:
                    clock = recognize(ImageOps.invert(crop(0, .695, .17, .82, 2)), "7")
                    stamp = parse_stamp(f"Timemark\n{beside_date}\n{clock}") or stamp
        if stamp:
            day, clock = stamp
            hour, minute = clock or (original.hour, original.minute)
            captured = datetime(day.year, day.month, day.day, hour, minute, tzinfo=original.tzinfo)
            if captured <= delivered:
                return captured
    return None


def hidden_forward_id(chat_id: int, name: str) -> int:
    normalized = " ".join(unicodedata.normalize("NFKC", name).lower().split())
    return -1 - int.from_bytes(hashlib.sha256(f"{chat_id}:{normalized}".encode()).digest()[:6], "big")


def forwarded_photo(pin: dict, photos: list[dict]) -> dict | None:
    if not photos:
        return None
    reply = pin["reply"]
    if reply:
        for photo in photos:
            if photo["mid"] == reply or photo["source_mid"] == reply:
                return photo
        return None
    gap = lambda photo: abs((photo["original"] - pin["original"]).total_seconds())
    closest_seconds = min(map(gap, photos))
    matches = [photo for photo in photos if gap(photo) == closest_seconds]
    if closest_seconds <= 120 and len({photo["at"] for photo in matches}) == 1:
        return matches[0]
    return None


async def capture_stamp(client, message, original: datetime, delivered: datetime) -> datetime | None:
    try:
        media = await client.download_media(message, file=bytes)
        if media:
            return await asyncio.to_thread(read_stamp, media, original, delivered)
    except (OSError, ValueError, subprocess.SubprocessError, TimeoutError):
        pass
    return None
