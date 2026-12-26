"""Chinese futures product names and shorthand normalization."""

from __future__ import annotations

import re


PRODUCTS = {
    "SHFE": {
        "au": ("黄金", "沪金"), "ag": ("白银", "沪银"), "cu": ("铜", "沪铜"),
        "al": ("铝", "沪铝"), "zn": ("锌", "沪锌"), "pb": ("铅", "沪铅"),
        "ni": ("镍", "沪镍"), "sn": ("锡", "沪锡"), "rb": ("螺纹钢", "螺纹"),
        "hc": ("热轧卷板", "热卷"), "ss": ("不锈钢",), "fu": ("燃料油", "燃油"),
        "bu": ("石油沥青", "沥青"), "ru": ("天然橡胶", "橡胶"), "sp": ("纸浆",),
        "ao": ("氧化铝",), "br": ("丁二烯橡胶",), "wr": ("线材",), "ad": ("铝合金",), "op": ("胶版纸",),
    },
    "DCE": {
        "a": ("豆一", "黄大豆1号"), "b": ("豆二", "黄大豆2号"), "c": ("玉米",),
        "cs": ("玉米淀粉",), "m": ("豆粕",), "y": ("豆油",), "p": ("棕榈油",),
        "i": ("铁矿石",), "j": ("焦炭",), "jm": ("焦煤",), "jd": ("鸡蛋",),
        "l": ("聚乙烯", "塑料"), "v": ("聚氯乙烯", "PVC"), "pp": ("聚丙烯",),
        "eg": ("乙二醇",), "eb": ("苯乙烯",), "pg": ("液化石油气", "液化气"),
        "bz": ("纯苯",), "lg": ("原木",), "rr": ("粳米",), "lh": ("生猪",), "fb": ("纤维板",), "bb": ("胶合板",),
    },
    "CZCE": {
        "WH": ("强麦", "强筋小麦"), "PM": ("普麦", "普通小麦"), "CF": ("棉花",),
        "SR": ("白糖",), "TA": ("PTA", "精对苯二甲酸"), "OI": ("菜籽油", "菜油"),
        "MA": ("甲醇",), "FG": ("玻璃",), "RM": ("菜籽粕", "菜粕"),
        "ZC": ("动力煤",), "SF": ("硅铁",), "SM": ("锰硅",), "CY": ("棉纱",),
        "AP": ("苹果",), "CJ": ("红枣",), "UR": ("尿素",), "SA": ("纯碱",),
        "PF": ("短纤",), "PK": ("花生",), "SH": ("烧碱",), "PX": ("对二甲苯",),
        "PR": ("瓶片",), "RI": ("早籼稻",), "LR": ("晚籼稻",), "JR": ("粳稻",),
        "RS": ("油菜籽",), "PL": ("丙烯",), "SO": ("葵花籽油",),
    },
    "CFFEX": {
        "IF": ("沪深300", "股指300"), "IH": ("上证50",), "IC": ("中证500",),
        "IM": ("中证1000",), "T": ("10年期国债", "十年国债"),
        "TF": ("5年期国债", "五年国债"), "TS": ("2年期国债", "两年国债"),
        "TL": ("30年期国债", "三十年国债"),
    },
    "INE": {
        "sc": ("原油",), "nr": ("20号胶",), "lu": ("低硫燃料油", "低硫燃油"),
        "bc": ("国际铜",), "ec": ("集运指数", "欧线"),
    },
    "GFEX": {
        "si": ("工业硅",), "lc": ("碳酸锂",), "ps": ("多晶硅",), "pt": ("铂", "铂金"), "pd": ("钯", "钯金"),
    },
}


def compact_query(value: str) -> str:
    return re.sub(r"[\s._-]+", "", str(value or "")).lower()


def product_for_query(query: str) -> list[tuple[str, str, tuple[str, ...]]]:
    compact = compact_query(query)
    matches = []
    for exchange, products in PRODUCTS.items():
        for product, names in products.items():
            tokens = (product, *names, exchange)
            if not compact or any(compact in compact_query(token) for token in tokens):
                matches.append((exchange, product, names))
    return matches


def product_from_instrument(instrument: str) -> str:
    match = re.match(r"([A-Za-z]+)", instrument)
    return match.group(1) if match else ""


def display_name(exchange: str, product: str) -> str:
    names = PRODUCTS.get(exchange, {}).get(product) or PRODUCTS.get(exchange, {}).get(product.lower())
    return names[0] if names else product
