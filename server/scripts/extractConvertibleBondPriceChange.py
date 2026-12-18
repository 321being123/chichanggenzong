import argparse
import json
import re
import urllib.request
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '..', 'ipo-report'))
from external_call_guard import guarded_urlopen

import fitz


DATE_PATTERN = r"(20\d{2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日"


def date_text(match):
    return f"{int(match.group(1)):04d}-{int(match.group(2)):02d}-{int(match.group(3)):02d}"



FLOOR_DIRECT_PATTERN = re.compile(
    r"(?:修正|调整)后(?:的)?[^。；]{0,30}?转股价格(?:应|将)?(?:不低于|不得低于)(?:人民币)?(\d+(?:\.\d+)?)元/股"
)
FLOOR_TWENTY_DAY_PATTERN = re.compile(
    r"股东(?:大)?会召开日?前(?:20|二十)个交易日内?(?:的)?(?:本)?公司(?:A股|H股)?股票交易均价(?:为)?(?:人民币)?(\d+(?:\.\d+)?)元/股"
)
FLOOR_PREVIOUS_DAY_PATTERN = re.compile(
    r"(?:股东(?:大)?会召开日?)?前(?:1|一个|一)交易日内?(?:的)?(?:本)?公司(?:A股|H股)?股票交易均价(?:为)?(?:人民币)?(\d+(?:\.\d+)?)元/股"
)


def extract_floor_price(text):
    """从下修实施公告正文提取「修正后转股价不得低于」的底价。

    1) 公告直接写出「修正后……转股价格应不低于 X 元/股」时取 X；
    2) 否则取「股东大会召开日前 20 个交易日 / 前 1 个交易日公司（A股）股票交易均价」较高者。
    兼容「为人民币X元/股」「前一个交易日」「本次修正后“XX转债”的转股价格」等常见写法。
    """
    floor_matches = list(FLOOR_DIRECT_PATTERN.finditer(text))
    floor_price = float(floor_matches[-1].group(1)) if floor_matches else None
    if floor_price is None:
        twenty_day = list(FLOOR_TWENTY_DAY_PATTERN.finditer(text))
        previous_day = list(FLOOR_PREVIOUS_DAY_PATTERN.finditer(text))
        values = [float(matches[-1].group(1)) for matches in (twenty_day, previous_day) if matches]
        floor_price = max(values) if values else None
    return floor_price

def extract_one(url):
    if not (url.startswith("https://static.cninfo.com.cn/")
            or url.startswith("https://www.sse.com.cn/")
            or url.startswith("https://big5.sse.com.cn/")
            or url.startswith("https://disc.static.szse.cn/")):
        raise ValueError("仅允许读取巨潮资讯或交易所官方 PDF")
    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with guarded_urlopen(request, timeout=30, source=None, dataset=f"bond-price-change-pdf:{url}") as response:
        data = response.read(12 * 1024 * 1024 + 1)
    if len(data) > 12 * 1024 * 1024:
        raise ValueError("公告 PDF 超过 12MB")
    document = fitz.open(stream=data, filetype="pdf")
    text = re.sub(r"\s+", "", "\n".join(page.get_text() for page in document))
    current_changes = list(re.finditer(
        r"(?:董事会(?:决定|同意)将|同意将).{0,50}?转股价格(?:由(\d+(?:\.\d+)?)元/股)?向下修正为(\d+(?:\.\d+)?)元/股",
        text,
    ))
    current_change = current_changes[-1] if current_changes else None
    changes = list(re.finditer(r"转股价格由(?:原来(?:的)?|人民币)?(\d+(?:\.\d+)?)元/股(?:调整|向下修正)为(?:人民币)?(\d+(?:\.\d+)?)元/股", text))
    changed = changes[-1] if changes else None
    before = changed or re.search(r"(?:调整|修正)前.{0,30}?转股价格[：:为]*(?:人民币)?(\d+(?:\.\d+)?)元/股", text)
    after = changed or re.search(r"(?:调整|修正)后.{0,30}?转股价格[：:为]*(?:人民币)?(\d+(?:\.\d+)?)元/股", text)
    price_before = float(before.group(1)) if before else None
    price_after = float(after.group(2) if before is after and after else after.group(1)) if after else None
    if current_change:
        price_after = float(current_change.group(2))
        if current_change.group(1):
            price_before = float(current_change.group(1))
        else:
            prior_prices = list(re.finditer(r"当期转股价格(?:即)?(\d+(?:\.\d+)?)元/股", text[:current_change.start()]))
            if prior_prices:
                price_before = float(prior_prices[-1].group(1))
    effective_matches = list(re.finditer(
        r"(?:(?:调整|修正)(?:后的)?.{0,30}?转股价格(?:生效日期|自)|(?:调整|修正)生效日期)[：:]?" + DATE_PATTERN,
        text,
    ))
    effective = effective_matches[-1] if effective_matches else None
    floor_price = extract_floor_price(text)
    meeting_matches = list(re.finditer(
        r"(?:于|在)?" + DATE_PATTERN + r"(?:召开|举行).{0,35}?股东(?:大)?会",
        text,
    ))
    proposal_matches = list(re.finditer(
        DATE_PATTERN + r"(?:召开)?.{0,25}?董事会.{0,45}?(?:提议|审议通过).{0,20}?向下修正",
        text,
    ))
    return {
        "source_url": url,
        "price_before": price_before,
        "price_after": price_after,
        "change_date": date_text(effective) if effective else None,
        "meeting_date": date_text(meeting_matches[-1]) if meeting_matches else None,
        "proposal_date": date_text(proposal_matches[-1]) if proposal_matches else None,
        "revision_floor_price": floor_price,
        "parser_version": "4",
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("urls", nargs="+")
    args = parser.parse_args()
    print(json.dumps([extract_one(url) for url in args.urls[:10]], ensure_ascii=False))


if __name__ == "__main__":
    main()
