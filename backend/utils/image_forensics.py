import io
import json
import sys
from PIL import Image, ExifTags
import exifread
import imagehash


def _ratio_to_float(value):
    try:
        return float(value.num) / float(value.den)
    except Exception:
        return None


def _convert_gps_to_decimal(values, ref):
    if not values or len(values) != 3:
        return None

    deg = _ratio_to_float(values[0])
    mins = _ratio_to_float(values[1])
    secs = _ratio_to_float(values[2])

    if deg is None or mins is None or secs is None:
        return None

    decimal = deg + (mins / 60.0) + (secs / 3600.0)
    if ref in ("S", "W"):
        decimal *= -1
    return round(decimal, 6)


def analyze_image(file_path):
    result = {
        "ok": True,
        "hash": None,
        "capturedAt": None,
        "gps": None,
        "warnings": []
    }

    with open(file_path, "rb") as f:
        data = f.read()

    image = Image.open(io.BytesIO(data))
    result["hash"] = str(imagehash.phash(image))

    tags = exifread.process_file(io.BytesIO(data), details=False)

    date_tag = tags.get("EXIF DateTimeOriginal") or tags.get("Image DateTime")
    if date_tag:
        result["capturedAt"] = str(date_tag)
    else:
        result["warnings"].append("No EXIF capture date found")

    lat_values = tags.get("GPS GPSLatitude")
    lat_ref = tags.get("GPS GPSLatitudeRef")
    lon_values = tags.get("GPS GPSLongitude")
    lon_ref = tags.get("GPS GPSLongitudeRef")

    if lat_values and lat_ref and lon_values and lon_ref:
        lat = _convert_gps_to_decimal(lat_values.values, str(lat_ref))
        lng = _convert_gps_to_decimal(lon_values.values, str(lon_ref))
        if lat is not None and lng is not None:
            result["gps"] = {"lat": lat, "lng": lng}
        else:
            result["warnings"].append("GPS data present but could not be parsed")
    else:
        result["warnings"].append("No EXIF GPS location found")

    # Fallback through Pillow if EXIF reader is sparse.
    if not result["capturedAt"]:
        exif_data = image.getexif()
        if exif_data:
            tag_map = {ExifTags.TAGS.get(k, k): v for k, v in exif_data.items()}
            dt = tag_map.get("DateTimeOriginal") or tag_map.get("DateTime")
            if dt:
                result["capturedAt"] = str(dt)

    return result


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "Missing image path"}))
        sys.exit(1)

    path = sys.argv[1]
    try:
        result = analyze_image(path)
        print(json.dumps(result))
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(1)


if __name__ == "__main__":
    main()
