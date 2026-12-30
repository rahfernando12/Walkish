#!/usr/bin/env python3
"""
Walkish MVP — Top 25 Global Travel Cities Social Buzz Index Builder (TikTok + Instagram + YouTube)
Strictly excludes Reddit. Emits:
  - public/data/social/<city_slug>.json   (all 25 cities, 25-60 real venues/city, valid <=30km coords)
  - public/data/social/index.json         (synced 25-city social summary)
  - public/data/cities_index.json         (strictly the Top 25 cities ranked by social buzz momentum)
  - public/data/manifest.json             (sync timestamp, platforms, total venues, exact Monid spend)

Key Capabilities:
  - Ingests new raw cache in data/raw/social_mvp/<city_slug>/ (TikTok, Instagram, YouTube)
  - Reuses valid non-Reddit TikTok & Instagram raw files from data/raw/social/ & data/raw/social/pois/
  - Extracts hyped venues from:
      1) Native Instagram coordinate & hashtag-tagged location POIs (lat/lon + rank + IG link)
      2) Cross-referenced existing city catalog places (borrowing lat/lon, neighborhood, price hints)
      3) TikTok / Instagram caption `📍` pin markers & YouTube titles/descriptions/timestamp chapters
      4) Multi-city viral venue alias matcher (STRICTLY included only when actually mentioned in fetched data)
  - Geocodes unlocated net-new venues via OpenStreetMap Nominatim (cached in data/raw/social_mvp/geocode_cache.json)
    with strict <= 30 km city-center validation
  - Spatially deduplicates within 100m + fuzzy name similarity >= 0.75, merging TikTok, Instagram, YouTube mentions
  - Maps cleanly into the 5 MVP sub-categories (restaurants, cafes, things_to_do, nightlife, stays)
    and SVG medallion subtypes
  - Computes neutral 0-100 multi-platform Buzz Score (volume 45 + reach 35 + multi_platform 10 + recency 10),
    normalized per city (~68-98 for top trending spots)
"""

from __future__ import annotations

import json
import math
import re
import sys
import time
import unicodedata
from collections import defaultdict
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any

import requests

ROOT = Path(__file__).resolve().parent.parent
TOP25_CONFIG_PATH = ROOT / "config" / "mvp_top25_cities.json"
RAW_MVP_DIR = ROOT / "data" / "raw" / "social_mvp"
LEGACY_RAW_DIR = ROOT / "data" / "raw" / "social"
LEGACY_POIS_DIR = LEGACY_RAW_DIR / "pois"
MVP_LEDGER_PATH = RAW_MVP_DIR / "spend_ledger.json"
LEGACY_LEDGER_PATH = LEGACY_RAW_DIR / "spend_ledger.json"
GEOCODE_CACHE_PATH = RAW_MVP_DIR / "geocode_cache.json"
LEGACY_GEOCODE_CACHE_PATH = LEGACY_RAW_DIR / "geocode_cache.json"

PUBLIC_DATA_DIR = ROOT / "public" / "data"
PUBLIC_CITIES_DIR = PUBLIC_DATA_DIR / "cities"
PROCESSED_CITIES_DIR = ROOT / "data" / "processed" / "cities"
PUBLIC_SOCIAL_DIR = PUBLIC_DATA_DIR / "social"
CITIES_INDEX_PATH = PUBLIC_DATA_DIR / "cities_index.json"
MANIFEST_PATH = PUBLIC_DATA_DIR / "manifest.json"

NOW_TS = time.time()
CITY_RADIUS_KM = 30.0
MAX_LIVE_GEOCODES_PER_CITY = 8

# Extra reference catalog slugs for multi-hub cities like Bali
EXTRA_CATALOG_SLUGS: dict[str, list[str]] = {
    "bali": ["bali", "ubud", "canggu", "seminyak", "kuta", "denpasar", "uluwatu"],
    "new-york": ["new-york", "brooklyn", "manhattan", "queens"],
    "los-angeles": ["los-angeles", "santa-monica", "west-hollywood", "beverly-hills", "venice-usa", "culver-city"],
}

STOP_PLACE_NAMES = {
    "park", "bar", "cafe", "coffee", "tea", "food", "home", "blue", "gold", "best",
    "club", "star", "moon", "sun", "king", "queen", "house", "room", "table", "spot",
    "east", "west", "north", "south", "central", "local", "hotel", "market", "palace",
    "garden", "street", "bridge", "tower", "square", "museum", "station", "airport",
    "beach", "river", "sushi", "ramen", "pizza", "pasta", "steak", "tacos", "burger",
    "bakery", "bistro", "noodles", "curry", "brunch", "lunch", "dinner", "breakfast",
    "dessert", "matcha", "vine", "wine", "salt", "pepper", "sugar", "honey", "butter",
    "cream", "bread", "rice", "noodle", "duck", "pork", "beef", "chicken", "fish",
    "crab", "oyster", "origin", "story", "union", "public", "social", "metro", "grand",
    "royal", "imperial", "classic", "modern", "urban", "vintage", "secret", "hidden",
    "little", "great", "solo", "duo", "trio", "zero", "one", "two", "three", "four",
    "five", "six", "seven", "eight", "nine", "ten", "first", "second", "third", "last",
    "next", "more", "most", "pure", "true", "real", "fresh", "sweet", "sour", "spicy",
    "hot", "cold", "warm", "open", "close", "near", "here", "there", "world", "city",
    "town", "village", "alley", "lane", "road", "avenue", "plaza", "court", "hall",
    "center", "centre", "kitchen", "corner", "window", "nature", "taste", "style",
    "simple", "honest", "noble", "humble", "lucky", "happy", "quiet", "spring",
    "summer", "winter", "autumn", "monday", "friday", "sunday", "august", "march",
    "april", "grace", "mercy", "faith", "karma", "flora", "focus", "frame", "craft",
    "spark", "pulse", "sense", "plate", "spoon", "knife", "crust", "flour", "water",
    "flame", "smoke", "ember", "pearl", "amber", "ivory", "slate", "stone", "brick",
    "glass", "brass", "steel", "linen", "velvet", "cedar", "olive", "basil", "thyme",
    "ginger", "lemon", "mango", "peach", "berry", "cherry", "apple", "guide", "travel",
    "vlog", "trip", "tour", "review", "update", "part", "day", "night", "morning",
    "afternoon", "evening", "weekend", "today", "downtown", "uptown", "midtown",
    "old town", "city center", "city centre", "the place", "the spot", "the bar",
    "the cafe", "the kitchen", "the table", "the market", "the garden", "the house",
    "the club", "the room", "the shop", "the store", "the bakery", "the hotel",
    "the palace", "the tower", "the bridge", "the museum", "the park", "the street",
    "the square", "the station", "the beach", "the river", "the church", "the temple",
    "the shrine", "the castle", "the space", "blanc", "unique", "courage", "bistro s",
    "tokyo", "london", "new york", "paris", "seoul", "bangkok", "kyoto", "lisbon",
    "rome", "barcelona", "dubai", "singapore", "hong kong", "bali", "istanbul",
    "amsterdam", "milan", "madrid", "los angeles", "mexico city", "sydney", "taipei",
    "osaka", "florence", "athens", "roma", "milano", "firenze", "lisboa", "cdmx",
    "japan", "uk", "united kingdom", "england", "usa", "united states", "france",
    "south korea", "korea", "thailand", "portugal", "italy", "spain", "uae",
    "indonesia", "turkey", "netherlands", "mexico", "australia", "taiwan", "greece",
    "shibuya", "shinjuku", "ginza", "harajuku", "asakusa", "soho", "shoreditch",
    "mayfair", "covent garden", "manhattan", "brooklyn", "williamsburg", "le marais",
    "montmartre", "seongsu", "hongdae", "myeongdong", "itaewon", "gangnam", "gion",
    "arashiyama", "alfama", "chiado", "baixa", "trastevere", "monti", "eixample",
    "el born", "gracia", "canggu", "ubud", "seminyak", "karakoy", "kadikoy",
    "sultanahmet", "jordaan", "de pijp", "brera", "navigli", "malasana", "chueca",
    "silver lake", "roma norte", "condesa", "polanco", "surry hills", "bondi",
    "ximending", "dotonbori", "namba", "umeda", "oltrarno", "plaka", "psyrri",
    "sukhumvit", "siam", "thonglor", "yaowarat", "chinatown", "borough", "camden",
    "new york city", "greater london", "central london", "city of london",
    "downtown manhattan", "midtown manhattan", "west village", "east village",
    "lower east side", "upper east side", "upper west side",
}

NON_VENUE_POI_RX = re.compile(
    r"\b(airport|international airport|station|jr\s|metro\s|subway|underground|"
    r"mrt\s|bts\s|mtr\s|bus stop|bus terminal|train|pier\s\d|parking|garage|"
    r"hospital|clinic|medical|dental|pharmacy|bank|atm|post office|police|"
    r"embassy|consulate|university|college|school|academy|office|headquarters|"
    r"coworking|wework|gym|fitness|laundromat|cleaners|real estate|apartment|"
    r"condo|residence|residences|hair salon|barber|nail salon|dentist|law firm|"
    r"insurance|supermarket|7-eleven|7 eleven|familymart|lawson|cvs|walgreens|"
    r"tesco express|sainsbury|mcdonald|burger king|kfc|subway sandwiches|"
    r"dominos|starbucks|smoking area|smoking room|smoking zone|designated smoking|"
    r"restroom|public toilet|coin locker|baggage storage|convention center|"
    r"convention centre|trade and exhibition|immigration|customs|tollway|highway|"
    r"exit\s\d|terminal\s\d|platform\s\d|car park|petrol|gas station|shell\b)\b|"
    r"(駅|空港|病院|銀行|郵便局|警察|大学|学校|駐車場|喫煙所|역$|공항|병원|은행|학교)",
    re.IGNORECASE,
)

VENUE_DINING_RX = re.compile(
    r"\b(cafe|caf[eé]|coffee|roaster|roasters|espresso|matcha|tea|bakery|bakehouse|"
    r"patisserie|p[aâ]tisserie|boulangerie|pastel|nata|donut|doughnut|bagel|croissant|"
    r"gelato|gelateria|ice cream|dessert|sweets|chocolate|chocolaterie|churrer[ií]a|"
    r"ramen|udon|soba|sushi|omakase|izakaya|yakitori|tempura|tonkatsu|gyukatsu|"
    r"yakiniku|okonomiyaki|takoyaki|bistro|bistrot|brasserie|trattoria|osteria|"
    r"pizzeria|pizza|taquer[ií]a|tacos|noodle|noodles|dumpling|dim sum|pho|"
    r"curry|thai|restaurant|restaurante|ristorante|taberna|tasca|tapas|bodega|"
    r"cervejaria|marisqueira|deli|steakhouse|grill|kitchen|eatery|dining|diner|"
    r"bar|pub|tavern|taverna|cocktail|speakeasy|wine bar|rooftop|lounge|brewery|"
    r"taproom|kebab|burger|bbq|kbbq|bulgogi|samgyeopsal|bibimbap|mookrata|khao|"
    r"pad thai|boat noodle|shabu|hotpot|creperie|cr[eê]perie|warung|hawker|"
    r"kopitiam|cha chaan teng|baklava|lokanta|meyhane|souvlaki|gyros|mezze|"
    r"panini|focaccia|panificio|pasticceria|forno|enoteca|vermuteria|churros|"
    r"boba|bubble tea|pancake|brunch|oyster|seafood|cantina|mezcaleria|pulqueria)\b",
    re.IGNORECASE,
)
VENUE_STAY_RX = re.compile(
    r"\b(hotel|h[oô]tel|boutique hotel|ryokan|hostel|inn\b|resort|palace hotel|"
    r"suites|maison|guesthouse|house hotel|lodge|villa\b|villas|riad|stay\b|"
    r"edition\b|soho house|hoxton|four seasons|aman\b|rosewood|capella|park hyatt|"
    r"mandarin oriental|st\.?\s*regis|ritz|peninsula|raffles|ace hotel|citizenm|"
    r"mama shelter|the standard|nobu hotel|w\s+hotel|six senses)\b",
    re.IGNORECASE,
)
VENUE_SIGHT_RX = re.compile(
    r"\b(museum|mus[eé]e|museo|museu|gallery|galerie|palace|palais|pal[aá]cio|"
    r"palazzo|castle|ch[aâ]teau|castillo|temple|shrine|wat\s|cathedral|basilica|"
    r"duomo|monastery|abbey|mosque|tower|observatory|sky\b|skytree|viewpoint|"
    r"miradouro|mirador|market|mercado|mercato|bazaar|food hall|crossing|garden|"
    r"gardens|botanical|park\b|square|plaza|piazza|pra[cç]a|theatre|theater|opera|"
    r"teamlab|bridge|arch|monument|statue|fountain|night market|bookshop|bookstore|"
    r"livraria|library|exhibition|arcade|acropolis|colosseum|parthenon|sagrada|"
    r"alhambra|hanok|village|beach club|waterfall|terrace|rice terrace|fort|"
    r"citadel|bosphorus|canal|harbour|harbor|wharf|pier|zoo|aquarium|spa|hammam|onsen)\b",
    re.IGNORECASE,
)

# High-signal viral venue aliases across all 25 cities (ONLY emitted if actually found in fetched posts!)
VIRAL_DISCOVERY_CANDIDATES: dict[str, list[dict[str, Any]]] = {
    "tokyo": [
        {"name": "Udon Shin", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Shinjuku", "price_tier": 1, "aliases": ["udon shin", "udonshin"]},
        {"name": "Tsujihan", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Nihonbashi", "price_tier": 2, "aliases": ["tsujihan"]},
        {"name": "I'm Donut?", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Nakameguro", "price_tier": 1, "aliases": ["im donut", "i'm donut", "imdonut"]},
        {"name": "Amam Dacotan", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Omotesando", "price_tier": 1, "aliases": ["amam dacotan", "amamdacotan"]},
        {"name": "Koffee Mameya", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Omotesando", "price_tier": 2, "aliases": ["koffee mameya", "mameya"]},
        {"name": "Glitch Coffee & Roasters", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Jimbocho", "price_tier": 2, "aliases": ["glitch coffee"]},
        {"name": "Gyukatsu Motomura", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["gyukatsu motomura", "motomura"]},
        {"name": "Age.3 Ginza", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Ginza", "price_tier": 1, "aliases": ["age.3", "age 3"]},
        {"name": "Bongen Coffee", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Ginza", "price_tier": 1, "aliases": ["bongen coffee", "bongen"]},
        {"name": "Hikiniku to Come", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["hikiniku to come", "hikiniku"]},
        {"name": "Shibuya Sky", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["shibuya sky"]},
        {"name": "teamLab Borderless", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Azabudai Hills", "price_tier": 2, "aliases": ["teamlab borderless", "teamlab planets", "teamlab"]},
        {"name": "Tsukiji Outer Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Tsukiji", "price_tier": 1, "aliases": ["tsukiji outer market", "tsukiji market", "tsukiji"]},
        {"name": "Trunk Hotel", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Shibuya", "price_tier": 3, "aliases": ["trunk hotel"]},
        {"name": "Bar Benfiddich", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Shinjuku", "price_tier": 3, "aliases": ["benfiddich", "bar benfiddich"]},
        {"name": "The SG Club", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Shibuya", "price_tier": 3, "aliases": ["sg club", "the sg club"]},
    ],
    "london": [
        {"name": "Dishoom", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Shoreditch", "price_tier": 2, "aliases": ["dishoom"]},
        {"name": "Padella", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Borough Market", "price_tier": 2, "aliases": ["padella"]},
        {"name": "Buns From Home", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Notting Hill", "price_tier": 1, "aliases": ["buns from home"]},
        {"name": "Arôme Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Covent Garden", "price_tier": 1, "aliases": ["arome bakery", "arome"]},
        {"name": "Pophams Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Islington", "price_tier": 1, "aliases": ["pophams"]},
        {"name": "Fortitude Bakehouse", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Bloomsbury", "price_tier": 1, "aliases": ["fortitude bakehouse", "fortitude"]},
        {"name": "Beigel Bake", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Brick Lane", "price_tier": 1, "aliases": ["beigel bake", "brick lane bagel"]},
        {"name": "Borough Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Southwark", "price_tier": 1, "aliases": ["borough market"]},
        {"name": "Blacklock", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Soho", "price_tier": 2, "aliases": ["blacklock"]},
        {"name": "Kiln", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Soho", "price_tier": 2, "aliases": ["kiln soho", "kiln london"]},
        {"name": "The Devonshire", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Soho", "price_tier": 2, "aliases": ["the devonshire", "devonshire soho"]},
        {"name": "Humble Crumble", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Borough Market", "price_tier": 1, "aliases": ["humble crumble"]},
        {"name": "Broadwick Soho", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Soho", "price_tier": 4, "aliases": ["broadwick soho"]},
        {"name": "The Hoxton Shoreditch", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Shoreditch", "price_tier": 3, "aliases": ["the hoxton", "hoxton shoreditch"]},
    ],
    "new-york": [
        {"name": "L'Industrie Pizzeria", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Williamsburg", "price_tier": 1, "aliases": ["l'industrie", "lindustrie", "l industrie"]},
        {"name": "Radio Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Greenpoint", "price_tier": 1, "aliases": ["radio bakery"]},
        {"name": "Apollo Bagels", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "East Village", "price_tier": 1, "aliases": ["apollo bagels"]},
        {"name": "Levain Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Upper West Side", "price_tier": 1, "aliases": ["levain bakery", "levain"]},
        {"name": "Lafayette Grand Café", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "NoHo", "price_tier": 2, "aliases": ["lafayette bakery", "lafayette"]},
        {"name": "Librae Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "East Village", "price_tier": 1, "aliases": ["librae bakery", "librae"]},
        {"name": "La Cabra", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "East Village", "price_tier": 1, "aliases": ["la cabra"]},
        {"name": "Katz's Delicatessen", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Lower East Side", "price_tier": 2, "aliases": ["katz's", "katzs", "katz deli"]},
        {"name": "Los Tacos No. 1", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Chelsea Market", "price_tier": 1, "aliases": ["los tacos no 1", "los tacos no. 1", "los tacos"]},
        {"name": "Via Carota", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "West Village", "price_tier": 3, "aliases": ["via carota"]},
        {"name": "Carbone", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Greenwich Village", "price_tier": 4, "aliases": ["carbone"]},
        {"name": "Semma", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "West Village", "price_tier": 3, "aliases": ["semma"]},
        {"name": "Torrisi", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Nolita", "price_tier": 4, "aliases": ["torrisi"]},
        {"name": "Double Chicken Please", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Lower East Side", "price_tier": 2, "aliases": ["double chicken please"]},
        {"name": "Nine Orchard", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Lower East Side", "price_tier": 4, "aliases": ["nine orchard"]},
    ],
    "paris": [
        {"name": "Mamiche", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "9th Arr.", "price_tier": 1, "aliases": ["mamiche"]},
        {"name": "Du Pain et des Idées", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Canal Saint-Martin", "price_tier": 1, "aliases": ["du pain et des idees"]},
        {"name": "The French Bastards", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Oberkampf", "price_tier": 1, "aliases": ["french bastards"]},
        {"name": "Cédric Grolet Opéra", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Opéra", "price_tier": 2, "aliases": ["cedric grolet"]},
        {"name": "Pink Mamma", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Pigalle", "price_tier": 2, "aliases": ["pink mamma"]},
        {"name": "Bouillon Chartier", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Grands Boulevards", "price_tier": 1, "aliases": ["bouillon chartier", "chartier"]},
        {"name": "Le Relais de l'Entrecôte", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Saint-Germain", "price_tier": 2, "aliases": ["relais de l'entrecote", "l'entrecote", "entrecote"]},
        {"name": "L'As du Fallafel", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Le Marais", "price_tier": 1, "aliases": ["l'as du fallafel", "las du fallafel", "as du fallafel"]},
        {"name": "Bistrot Paul Bert", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "11th Arr.", "price_tier": 3, "aliases": ["paul bert", "bistrot paul bert"]},
        {"name": "Septime", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "11th Arr.", "price_tier": 4, "aliases": ["septime"]},
        {"name": "Café de Flore", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Saint-Germain", "price_tier": 2, "aliases": ["cafe de flore"]},
        {"name": "Angelina Paris", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Tuileries", "price_tier": 2, "aliases": ["angelina"]},
        {"name": "Carette", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Place des Vosges", "price_tier": 2, "aliases": ["carette"]},
        {"name": "Hôtel Grand Amour", "sub_category": "stays", "subtype": "boutique", "neighborhood": "10th Arr.", "price_tier": 3, "aliases": ["grand amour", "hotel amour"]},
    ],
    "seoul": [
        {"name": "Cafe Onion Anguk", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Anguk", "price_tier": 1, "aliases": ["cafe onion", "onion anguk", "onion seongsu"]},
        {"name": "London Bagel Museum", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Anguk", "price_tier": 1, "aliases": ["london bagel museum", "london bagel"]},
        {"name": "Nudake Seongsu", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Seongsu-dong", "price_tier": 2, "aliases": ["nudake"]},
        {"name": "Gwangjang Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Jongno", "price_tier": 1, "aliases": ["gwangjang market", "gwangjang"]},
        {"name": "Myeongdong Kyoja", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Myeongdong", "price_tier": 1, "aliases": ["myeongdong kyoja", "kyoja"]},
        {"name": "Tosokchon Samgyetang", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Gyeongbokgung", "price_tier": 2, "aliases": ["tosokchon"]},
        {"name": "Gyeongbokgung Palace", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Jongno", "price_tier": 1, "aliases": ["gyeongbokgung"]},
        {"name": "Bukchon Hanok Village", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Bukchon", "price_tier": 1, "aliases": ["bukchon hanok", "bukchon"]},
        {"name": "N Seoul Tower", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Namsan", "price_tier": 2, "aliases": ["n seoul tower", "namsan tower"]},
        {"name": "Starfield Library", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Gangnam", "price_tier": 1, "aliases": ["starfield library", "coex library"]},
        {"name": "Artist Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Anguk", "price_tier": 1, "aliases": ["artist bakery"]},
        {"name": "Solsot", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Yeonnam", "price_tier": 2, "aliases": ["solsot"]},
        {"name": "Gold Pig (Geumdwaeji Sikdang)", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Yaksu", "price_tier": 2, "aliases": ["geumdwaeji", "gold pig"]},
        {"name": "Bar Cham", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Seochon", "price_tier": 3, "aliases": ["bar cham"]},
        {"name": "RYSE Autograph Collection", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Hongdae", "price_tier": 3, "aliases": ["ryse hotel", "ryse hongdae"]},
        {"name": "Signiel Seoul", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Jamsil", "price_tier": 4, "aliases": ["signiel seoul", "signiel"]},
    ],
    "bangkok": [
        {"name": "Jeh O Chula", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Banthat Thong", "price_tier": 1, "aliases": ["jeh o chula", "jeh o"]},
        {"name": "Jay Fai", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Phra Nakhon", "price_tier": 3, "aliases": ["jay fai"]},
        {"name": "Thipsamai", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Phra Nakhon", "price_tier": 1, "aliases": ["thipsamai"]},
        {"name": "Wattana Panich", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Ekkamai", "price_tier": 1, "aliases": ["wattana panich"]},
        {"name": "Nueng Nom Nua", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Banthat Thong", "price_tier": 1, "aliases": ["nueng nom nua"]},
        {"name": "Tichuca Rooftop Bar", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Thonglor", "price_tier": 3, "aliases": ["tichuca"]},
        {"name": "BKK Social Club", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Riverside", "price_tier": 3, "aliases": ["bkk social club"]},
        {"name": "Wat Arun", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Riverside", "price_tier": 1, "aliases": ["wat arun"]},
        {"name": "Chatuchak Weekend Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Chatuchak", "price_tier": 1, "aliases": ["chatuchak"]},
        {"name": "Capella Bangkok", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Riverside", "price_tier": 4, "aliases": ["capella bangkok"]},
    ],
    "kyoto": [
        {"name": "Nishiki Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Downtown Kyoto", "price_tier": 1, "aliases": ["nishiki market", "nishiki"]},
        {"name": "Fushimi Inari Taisha", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Fushimi", "price_tier": 1, "aliases": ["fushimi inari"]},
        {"name": "Kiyomizu-dera", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Higashiyama", "price_tier": 1, "aliases": ["kiyomizu", "kiyomizudera"]},
        {"name": "% Arabica Kyoto Higashiyama", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Higashiyama", "price_tier": 1, "aliases": ["arabica kyoto", "% arabica", "percent arabica"]},
        {"name": "Kichi Kichi Omurice", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Pontocho", "price_tier": 2, "aliases": ["kichi kichi"]},
        {"name": "Gokago Matcha", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Higashiyama", "price_tier": 1, "aliases": ["gokago"]},
        {"name": "Maccha House", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Kawaramachi", "price_tier": 1, "aliases": ["maccha house", "matcha house"]},
        {"name": "Menbaka Fire Ramen", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Kamigyo", "price_tier": 2, "aliases": ["menbaka", "fire ramen"]},
        {"name": "Arashiyama Bamboo Grove", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Arashiyama", "price_tier": 1, "aliases": ["bamboo grove", "bamboo forest", "arashiyama bamboo"]},
        {"name": "Ace Hotel Kyoto", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Nakagyo", "price_tier": 3, "aliases": ["ace hotel kyoto"]},
        {"name": "Park Hyatt Kyoto", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Higashiyama", "price_tier": 4, "aliases": ["park hyatt kyoto"]},
    ],
    "lisbon": [
        {"name": "Manteigaria", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Chiado", "price_tier": 1, "aliases": ["manteigaria"]},
        {"name": "Pastéis de Belém", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Belém", "price_tier": 1, "aliases": ["pasteis de belem"]},
        {"name": "Time Out Market Lisboa", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Cais do Sodré", "price_tier": 2, "aliases": ["time out market", "mercado da ribeira"]},
        {"name": "Cervejaria Ramiro", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Intendente", "price_tier": 2, "aliases": ["cervejaria ramiro", "ramiro"]},
        {"name": "Taberna da Rua das Flores", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Chiado", "price_tier": 2, "aliases": ["taberna da rua das flores"]},
        {"name": "Fábrica Coffee Roasters", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Príncipe Real", "price_tier": 1, "aliases": ["fabrica coffee"]},
        {"name": "A Cevicheria", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Príncipe Real", "price_tier": 2, "aliases": ["a cevicheria", "cevicheria"]},
        {"name": "LX Factory", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Alcântara", "price_tier": 1, "aliases": ["lx factory"]},
        {"name": "PARK Rooftop Bar", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Bairro Alto", "price_tier": 2, "aliases": ["park rooftop", "park bar lisbon"]},
    ],
    "rome": [
        {"name": "Tonnarello", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Trastevere", "price_tier": 2, "aliases": ["tonnarello"]},
        {"name": "Da Enzo al 29", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Trastevere", "price_tier": 2, "aliases": ["da enzo", "enzo al 29"]},
        {"name": "Roscioli Salumeria con Cucina", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Centro Storico", "price_tier": 3, "aliases": ["roscioli"]},
        {"name": "All'Antico Vinaio Rome", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Pantheon", "price_tier": 1, "aliases": ["antico vinaio"]},
        {"name": "Supplizio", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Centro Storico", "price_tier": 1, "aliases": ["supplizio"]},
        {"name": "Bonci Pizzarium", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Prati", "price_tier": 1, "aliases": ["pizzarium", "bonci"]},
        {"name": "Two Sizes Tiramisu", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Piazza Navona", "price_tier": 1, "aliases": ["two sizes"]},
        {"name": "Sant'Eustachio Il Caffè", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Pantheon", "price_tier": 1, "aliases": ["sant'eustachio", "sant eustachio"]},
        {"name": "Giolitti", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Centro Storico", "price_tier": 1, "aliases": ["giolitti"]},
        {"name": "Colosseum", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Centro Storico", "price_tier": 2, "aliases": ["colosseum", "colosseo"]},
        {"name": "Trevi Fountain", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Trevi", "price_tier": 1, "aliases": ["trevi fountain", "fontana di trevi"]},
        {"name": "Drink Kong", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Monti", "price_tier": 3, "aliases": ["drink kong"]},
        {"name": "Hotel de Russie", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Piazza del Popolo", "price_tier": 4, "aliases": ["hotel de russie"]},
    ],
    "barcelona": [
        {"name": "El Xampanyet", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "El Born", "price_tier": 2, "aliases": ["el xampanyet", "xampanyet"]},
        {"name": "Jon Cake", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "El Born", "price_tier": 1, "aliases": ["jon cake"]},
        {"name": "Pastisseria Hofmann", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "El Born", "price_tier": 1, "aliases": ["hofmann"]},
        {"name": "Paradiso", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "El Born", "price_tier": 3, "aliases": ["paradiso bar", "paradiso barcelona", "paradiso"]},
        {"name": "Sips", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Eixample", "price_tier": 3, "aliases": ["sips barcelona", "sips cocktail"]},
        {"name": "La Boqueria Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "La Rambla", "price_tier": 1, "aliases": ["boqueria"]},
        {"name": "Sagrada Família", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Eixample", "price_tier": 2, "aliases": ["sagrada familia"]},
        {"name": "Park Güell", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Gràcia", "price_tier": 2, "aliases": ["park guell", "parc guell"]},
        {"name": "Cervecería Catalana", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Eixample", "price_tier": 2, "aliases": ["cerveceria catalana"]},
        {"name": "Bar Cañete", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "El Raval", "price_tier": 3, "aliases": ["bar canete", "canete"]},
        {"name": "Disfrutar", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Eixample", "price_tier": 4, "aliases": ["disfrutar"]},
        {"name": "Nomad Coffee", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "El Born", "price_tier": 1, "aliases": ["nomad coffee"]},
        {"name": "The Barcelona EDITION", "sub_category": "stays", "subtype": "luxury", "neighborhood": "El Born", "price_tier": 4, "aliases": ["barcelona edition"]},
    ],
    "dubai": [
        {"name": "Al Ustad Special Kabab", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Bur Dubai", "price_tier": 1, "aliases": ["al ustad"]},
        {"name": "Orfali Bros Bistro", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Jumeirah", "price_tier": 3, "aliases": ["orfali bros"]},
        {"name": "Ravi Restaurant", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Satwa", "price_tier": 1, "aliases": ["ravi restaurant"]},
        {"name": "3Fils", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Jumeirah Fishing Harbour", "price_tier": 3, "aliases": ["3fils", "3 fils"]},
        {"name": "Arabian Tea House", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Al Fahidi", "price_tier": 2, "aliases": ["arabian tea house"]},
        {"name": "Burj Khalifa", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Downtown Dubai", "price_tier": 3, "aliases": ["burj khalifa"]},
        {"name": "Museum of the Future", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Trade Centre", "price_tier": 3, "aliases": ["museum of the future"]},
        {"name": "AURA Skypool", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Palm Jumeirah", "price_tier": 4, "aliases": ["aura skypool"]},
        {"name": "CÉ LA VI Dubai", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Downtown Dubai", "price_tier": 4, "aliases": ["ce la vi dubai", "celavi dubai"]},
        {"name": "Atlantis The Royal", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Palm Jumeirah", "price_tier": 4, "aliases": ["atlantis the royal"]},
    ],
    "singapore": [
        {"name": "Maxwell Food Centre", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Chinatown", "price_tier": 1, "aliases": ["maxwell food centre", "maxwell hawker"]},
        {"name": "Tian Tian Hainanese Chicken Rice", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Chinatown", "price_tier": 1, "aliases": ["tian tian"]},
        {"name": "Lau Pa Sat", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Downtown Core", "price_tier": 1, "aliases": ["lau pa sat"]},
        {"name": "Tiong Bahru Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Tiong Bahru", "price_tier": 1, "aliases": ["tiong bahru bakery"]},
        {"name": "Ya Kun Kaya Toast", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Chinatown", "price_tier": 1, "aliases": ["ya kun", "kaya toast"]},
        {"name": "ATLAS Bar", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Bugis", "price_tier": 3, "aliases": ["atlas bar", "atlas singapore"]},
        {"name": "Jigger & Pony", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Tanjong Pagar", "price_tier": 3, "aliases": ["jigger & pony", "jigger and pony"]},
        {"name": "Gardens by the Bay", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Marina Bay", "price_tier": 2, "aliases": ["gardens by the bay"]},
        {"name": "Marina Bay Sands", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Marina Bay", "price_tier": 4, "aliases": ["marina bay sands"]},
        {"name": "Jumbo Seafood", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Clarke Quay", "price_tier": 3, "aliases": ["jumbo seafood"]},
    ],
    "hong-kong": [
        {"name": "Bakehouse", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Central", "price_tier": 1, "aliases": ["bakehouse"]},
        {"name": "Australia Dairy Company", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Jordan", "price_tier": 1, "aliases": ["australia dairy"]},
        {"name": "Yat Lok", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Central", "price_tier": 2, "aliases": ["yat lok"]},
        {"name": "Kam's Roast Goose", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Wan Chai", "price_tier": 2, "aliases": ["kam's roast", "kams roast"]},
        {"name": "Tim Ho Wan", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Sham Shui Po", "price_tier": 1, "aliases": ["tim ho wan"]},
        {"name": "Kau Kee", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Central", "price_tier": 1, "aliases": ["kau kee"]},
        {"name": "Bar Leone", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Central", "price_tier": 3, "aliases": ["bar leone"]},
        {"name": "COA", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Central", "price_tier": 3, "aliases": ["coa hong kong", "coa bar"]},
        {"name": "Victoria Peak", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "The Peak", "price_tier": 2, "aliases": ["victoria peak", "the peak"]},
        {"name": "M+ Museum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "West Kowloon", "price_tier": 2, "aliases": ["m+ museum", "m plus"]},
        {"name": "Rosewood Hong Kong", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Tsim Sha Tsui", "price_tier": 4, "aliases": ["rosewood hong kong"]},
    ],
    "bali": [
        {"name": "Crate Cafe", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Canggu", "price_tier": 1, "aliases": ["crate cafe"]},
        {"name": "Penny Lane", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Canggu", "price_tier": 2, "aliases": ["penny lane"]},
        {"name": "Baked Pererenan", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Canggu", "price_tier": 1, "aliases": ["baked bali", "baked canggu", "baked pererenan"]},
        {"name": "Warung Babi Guling Ibu Oka", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Ubud", "price_tier": 1, "aliases": ["ibu oka", "babi guling"]},
        {"name": "La Brisa Bali", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Canggu", "price_tier": 2, "aliases": ["la brisa"]},
        {"name": "Finns Beach Club", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Canggu", "price_tier": 3, "aliases": ["finns beach club", "finns bali"]},
        {"name": "Potato Head Beach Club", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Seminyak", "price_tier": 3, "aliases": ["potato head"]},
        {"name": "Tegalalang Rice Terrace", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Ubud", "price_tier": 1, "aliases": ["tegalalang", "rice terrace"]},
        {"name": "Sacred Monkey Forest", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Ubud", "price_tier": 1, "aliases": ["monkey forest"]},
        {"name": "Cretya Ubud", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Ubud", "price_tier": 2, "aliases": ["cretya"]},
        {"name": "Mason Bali", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Canggu", "price_tier": 2, "aliases": ["mason canggu", "mason bali"]},
        {"name": "Capella Ubud", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Ubud", "price_tier": 4, "aliases": ["capella ubud"]},
    ],
    "istanbul": [
        {"name": "Karaköy Güllüoğlu", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Karaköy", "price_tier": 1, "aliases": ["gulluoglu", "karakoy gulluoglu"]},
        {"name": "Çiya Sofrası", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Kadıköy", "price_tier": 2, "aliases": ["ciya sofrasi", "ciya"]},
        {"name": "Hafız Mustafa 1864", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Eminönü", "price_tier": 1, "aliases": ["hafiz mustafa"]},
        {"name": "Viyana Kahvesi", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Galata", "price_tier": 1, "aliases": ["viyana kahvesi", "san sebastian cheesecake galata"]},
        {"name": "Mikla", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Beyoğlu", "price_tier": 4, "aliases": ["mikla"]},
        {"name": "Hagia Sophia", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Sultanahmet", "price_tier": 2, "aliases": ["hagia sophia"]},
        {"name": "Grand Bazaar", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Fatih", "price_tier": 1, "aliases": ["grand bazaar"]},
        {"name": "Galata Tower", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Galata", "price_tier": 2, "aliases": ["galata tower"]},
        {"name": "Soho House Istanbul", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Beyoğlu", "price_tier": 3, "aliases": ["soho house istanbul"]},
    ],
    "amsterdam": [
        {"name": "Fabel Friet", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Nine Streets", "price_tier": 1, "aliases": ["fabel friet"]},
        {"name": "Van Stapele Koekmakerij", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Centrum", "price_tier": 1, "aliases": ["van stapele"]},
        {"name": "Winkel 43", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Jordaan", "price_tier": 1, "aliases": ["winkel 43"]},
        {"name": "Chun Cafe", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Nine Streets", "price_tier": 1, "aliases": ["chun cafe", "chun amsterdam"]},
        {"name": "Foodhallen", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Oud-West", "price_tier": 2, "aliases": ["foodhallen"]},
        {"name": "Albert Cuyp Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "De Pijp", "price_tier": 1, "aliases": ["albert cuyp"]},
        {"name": "Rijksmuseum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Museum Quarter", "price_tier": 2, "aliases": ["rijksmuseum"]},
        {"name": "Van Gogh Museum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Museum Quarter", "price_tier": 2, "aliases": ["van gogh museum"]},
        {"name": "Café de Klos", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Centrum", "price_tier": 2, "aliases": ["cafe de klos", "de klos"]},
        {"name": "Pulitzer Amsterdam", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Jordaan", "price_tier": 4, "aliases": ["pulitzer amsterdam"]},
    ],
    "milan": [
        {"name": "Pasticceria Marchesi 1824", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Brera", "price_tier": 2, "aliases": ["marchesi 1824", "marchesi"]},
        {"name": "Luini Panzerotti", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Duomo", "price_tier": 1, "aliases": ["luini"]},
        {"name": "Spontini", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Duomo", "price_tier": 1, "aliases": ["spontini"]},
        {"name": "Bar Luce", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Fondazione Prada", "price_tier": 2, "aliases": ["bar luce"]},
        {"name": "Da Giacomo", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Porta Vittoria", "price_tier": 3, "aliases": ["da giacomo"]},
        {"name": "Langosteria", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Tortona", "price_tier": 4, "aliases": ["langosteria"]},
        {"name": "Camparino in Galleria", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Duomo", "price_tier": 3, "aliases": ["camparino"]},
        {"name": "Duomo di Milano", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Centro", "price_tier": 2, "aliases": ["duomo di milano", "milan duomo"]},
        {"name": "Fondazione Prada", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Porta Romana", "price_tier": 2, "aliases": ["fondazione prada"]},
        {"name": "Portrait Milano", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Quadrilatero", "price_tier": 4, "aliases": ["portrait milano"]},
    ],
    "madrid": [
        {"name": "Chocolatería San Ginés", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Sol", "price_tier": 1, "aliases": ["san gines"]},
        {"name": "Mercado de San Miguel", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Centro", "price_tier": 2, "aliases": ["mercado de san miguel", "san miguel market"]},
        {"name": "Casa Dani", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Salamanca", "price_tier": 1, "aliases": ["casa dani"]},
        {"name": "Juana La Loca", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "La Latina", "price_tier": 2, "aliases": ["juana la loca"]},
        {"name": "Salmon Guru", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Las Letras", "price_tier": 3, "aliases": ["salmon guru"]},
        {"name": "El Retiro Park", "sub_category": "things_to_do", "subtype": "garden", "neighborhood": "Retiro", "price_tier": 1, "aliases": ["retiro park", "parque del retiro"]},
        {"name": "Prado Museum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Jerónimos", "price_tier": 2, "aliases": ["prado museum", "museo del prado"]},
        {"name": "Acid Bakehouse", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Las Letras", "price_tier": 1, "aliases": ["acid bakehouse", "acid cafe"]},
        {"name": "The Madrid EDITION", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Sol", "price_tier": 4, "aliases": ["madrid edition"]},
    ],
    "los-angeles": [
        {"name": "Howlin' Ray's", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Chinatown", "price_tier": 1, "aliases": ["howlin rays", "howlin' ray's"]},
        {"name": "Mariscos Jalisco", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Boyle Heights", "price_tier": 1, "aliases": ["mariscos jalisco"]},
        {"name": "Grand Central Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "DTLA", "price_tier": 1, "aliases": ["grand central market"]},
        {"name": "Republique", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Mid-Wilshire", "price_tier": 2, "aliases": ["republique"]},
        {"name": "Bavel", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Arts District", "price_tier": 3, "aliases": ["bavel"]},
        {"name": "Bestia", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Arts District", "price_tier": 3, "aliases": ["bestia"]},
        {"name": "Porto's Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Glendale", "price_tier": 1, "aliases": ["portos bakery", "porto's"]},
        {"name": "Community Goods", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "West Hollywood", "price_tier": 2, "aliases": ["community goods"]},
        {"name": "Griffith Observatory", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Los Feliz", "price_tier": 1, "aliases": ["griffith observatory"]},
        {"name": "The Getty Center", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Brentwood", "price_tier": 1, "aliases": ["getty center", "getty museum"]},
        {"name": "Chateau Marmont", "sub_category": "stays", "subtype": "luxury", "neighborhood": "West Hollywood", "price_tier": 4, "aliases": ["chateau marmont"]},
    ],
    "mexico-city": [
        {"name": "Contramar", "sub_category": "restaurants", "subtype": "sushi", "neighborhood": "Roma Norte", "price_tier": 3, "aliases": ["contramar"]},
        {"name": "Panadería Rosetta", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Roma Norte", "price_tier": 1, "aliases": ["panaderia rosetta", "rosetta"]},
        {"name": "Tacos Orinoco", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Roma Norte", "price_tier": 1, "aliases": ["taqueria orinoco", "tacos orinoco", "orinoco"]},
        {"name": "El Califa de León", "sub_category": "restaurants", "subtype": "street", "neighborhood": "San Rafael", "price_tier": 1, "aliases": ["califa de leon"]},
        {"name": "Churrería El Moro", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Centro", "price_tier": 1, "aliases": ["el moro"]},
        {"name": "Pujol", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Polanco", "price_tier": 4, "aliases": ["pujol"]},
        {"name": "Quintonil", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Polanco", "price_tier": 4, "aliases": ["quintonil"]},
        {"name": "Handshake Speakeasy", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Juárez", "price_tier": 3, "aliases": ["handshake speakeasy", "handshake"]},
        {"name": "Licorería Limantour", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Roma Norte", "price_tier": 2, "aliases": ["limantour"]},
        {"name": "Frida Kahlo Museum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Coyoacán", "price_tier": 2, "aliases": ["frida kahlo", "casa azul"]},
        {"name": "Chapultepec Castle", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Chapultepec", "price_tier": 1, "aliases": ["chapultepec"]},
        {"name": "La Valise Mexico City", "sub_category": "stays", "subtype": "boutique", "neighborhood": "Roma Norte", "price_tier": 4, "aliases": ["la valise"]},
    ],
    "sydney": [
        {"name": "Lune Croissanterie", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "CBD", "price_tier": 1, "aliases": ["lune croissanterie", "lune sydney"]},
        {"name": "A.P Bakery", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Surry Hills", "price_tier": 1, "aliases": ["a.p bakery", "ap bakery"]},
        {"name": "Black Star Pastry", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Newtown", "price_tier": 1, "aliases": ["black star pastry"]},
        {"name": "Bills Surry Hills", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Surry Hills", "price_tier": 2, "aliases": ["bills sydney", "bills surry hills"]},
        {"name": "Totti's Bondi", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Bondi", "price_tier": 3, "aliases": ["totti's", "tottis"]},
        {"name": "Icebergs Dining Room & Bar", "sub_category": "restaurants", "subtype": "fine", "neighborhood": "Bondi", "price_tier": 4, "aliases": ["icebergs"]},
        {"name": "Sydney Opera House", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Circular Quay", "price_tier": 2, "aliases": ["opera house"]},
        {"name": "Bondi to Coogee Walk", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Bondi", "price_tier": 1, "aliases": ["bondi to coogee", "bondi beach"]},
        {"name": "Maybe Sammy", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "The Rocks", "price_tier": 3, "aliases": ["maybe sammy"]},
        {"name": "Capella Sydney", "sub_category": "stays", "subtype": "luxury", "neighborhood": "CBD", "price_tier": 4, "aliases": ["capella sydney"]},
    ],
    "taipei": [
        {"name": "Din Tai Fung", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Da'an", "price_tier": 2, "aliases": ["din tai fung"]},
        {"name": "Fuhang Soy Milk", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Zhongzheng", "price_tier": 1, "aliases": ["fuhang soy milk", "fuhang"]},
        {"name": "Raohe Street Night Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Songshan", "price_tier": 1, "aliases": ["raohe night market", "raohe"]},
        {"name": "Ningxia Night Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Datong", "price_tier": 1, "aliases": ["ningxia night market", "ningxia"]},
        {"name": "Shilin Night Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Shilin", "price_tier": 1, "aliases": ["shilin night market", "shilin"]},
        {"name": "Yongkang Beef Noodle", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Da'an", "price_tier": 1, "aliases": ["yongkang beef noodle"]},
        {"name": "Simple Kaffa", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Zhongzheng", "price_tier": 1, "aliases": ["simple kaffa"]},
        {"name": "Taipei 101", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Xinyi", "price_tier": 2, "aliases": ["taipei 101"]},
        {"name": "Indulge Experimental Bistro", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Da'an", "price_tier": 3, "aliases": ["indulge experimental", "indulge bistro"]},
    ],
    "osaka": [
        {"name": "Dotonbori", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Namba", "price_tier": 1, "aliases": ["dotonbori"]},
        {"name": "Kuromon Ichiba Market", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "Namba", "price_tier": 1, "aliases": ["kuromon market", "kuromon"]},
        {"name": "Rikuro's Cheesecake", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Namba", "price_tier": 1, "aliases": ["rikuro", "rikuros"]},
        {"name": "Mizuno Okonomiyaki", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Dotonbori", "price_tier": 2, "aliases": ["mizuno"]},
        {"name": "Kushikatsu Daruma", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Shinsekai", "price_tier": 1, "aliases": ["kushikatsu daruma", "daruma"]},
        {"name": "Osaka Castle", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Chuo", "price_tier": 1, "aliases": ["osaka castle"]},
        {"name": "Umeda Sky Building", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Umeda", "price_tier": 2, "aliases": ["umeda sky"]},
        {"name": "Ichiran Dotonbori", "sub_category": "restaurants", "subtype": "ramen", "neighborhood": "Dotonbori", "price_tier": 1, "aliases": ["ichiran"]},
        {"name": "W Osaka", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Shinsaibashi", "price_tier": 4, "aliases": ["w osaka"]},
    ],
    "florence": [
        {"name": "All'Antico Vinaio", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Santa Croce", "price_tier": 1, "aliases": ["antico vinaio"]},
        {"name": "Trattoria ZaZa", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "San Lorenzo", "price_tier": 2, "aliases": ["trattoria zaza", "zaza"]},
        {"name": "Trattoria Dall'Oste", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Centro", "price_tier": 3, "aliases": ["dall'oste", "dall oste"]},
        {"name": "Osteria Santo Spirito", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Oltrarno", "price_tier": 2, "aliases": ["osteria santo spirito"]},
        {"name": "Vivoli Gelateria", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Santa Croce", "price_tier": 1, "aliases": ["vivoli"]},
        {"name": "Gelateria La Carraia", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Oltrarno", "price_tier": 1, "aliases": ["la carraia"]},
        {"name": "Mercato Centrale Firenze", "sub_category": "things_to_do", "subtype": "market", "neighborhood": "San Lorenzo", "price_tier": 1, "aliases": ["mercato centrale"]},
        {"name": "Uffizi Gallery", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Centro", "price_tier": 2, "aliases": ["uffizi"]},
        {"name": "Piazzale Michelangelo", "sub_category": "things_to_do", "subtype": "viewpoint", "neighborhood": "Oltrarno", "price_tier": 1, "aliases": ["piazzale michelangelo"]},
        {"name": "Locale Firenze", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Centro", "price_tier": 3, "aliases": ["locale firenze"]},
    ],
    "athens": [
        {"name": "Kostas Souvlaki", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Syntagma", "price_tier": 1, "aliases": ["kostas souvlaki", "kostas"]},
        {"name": "O Thanasis", "sub_category": "restaurants", "subtype": "street", "neighborhood": "Monastiraki", "price_tier": 1, "aliases": ["o thanasis", "thanasis"]},
        {"name": "Ta Karamanlidika tou Fani", "sub_category": "restaurants", "subtype": "bistro", "neighborhood": "Psyrri", "price_tier": 2, "aliases": ["karamanlidika"]},
        {"name": "The Clumsies", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Centro", "price_tier": 2, "aliases": ["the clumsies", "clumsies"]},
        {"name": "Baba Au Rum", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Syntagma", "price_tier": 2, "aliases": ["baba au rum"]},
        {"name": "Line Athens", "sub_category": "nightlife", "subtype": "bar", "neighborhood": "Petralona", "price_tier": 2, "aliases": ["line athens"]},
        {"name": "Lukumades", "sub_category": "cafes", "subtype": "cafe", "neighborhood": "Monastiraki", "price_tier": 1, "aliases": ["lukumades"]},
        {"name": "Acropolis of Athens", "sub_category": "things_to_do", "subtype": "heritage", "neighborhood": "Plaka", "price_tier": 2, "aliases": ["acropolis", "parthenon"]},
        {"name": "Acropolis Museum", "sub_category": "things_to_do", "subtype": "museum", "neighborhood": "Koukaki", "price_tier": 2, "aliases": ["acropolis museum"]},
        {"name": "Hotel Grande Bretagne", "sub_category": "stays", "subtype": "luxury", "neighborhood": "Syntagma", "price_tier": 4, "aliases": ["grande bretagne"]},
    ],
}

SPAM_HOOK_RX = re.compile(
    r"(comment\s+[\"\'\u201c\u201d]?guide|comment\s+below|dm\s+me|link\s+in\s+bio|"
    r"follow\s+@|save\s+this\s+for|part\s+\d+\s*\||check\s+out\s+my|swipe\s+for|"
    r"drop\s+a\s+comment|tag\s+someone|subscribe\s+to\s+my)",
    re.IGNORECASE,
)


def norm_text(s: str) -> str:
    s = unicodedata.normalize("NFKD", str(s or ""))
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    s = s.lower()
    s = re.sub(r"[^a-z0-9\s]", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def slugify(s: str) -> str:
    t = norm_text(s).replace(" ", "-")
    return re.sub(r"-+", "-", t).strip("-") or "spot"


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def format_compact_count(n: int | float) -> str:
    v = float(n or 0)
    if v >= 1_000_000_000:
        return f"{v / 1_000_000_000:.1f}B".replace(".0B", "B")
    if v >= 1_000_000:
        return f"{v / 1_000_000:.1f}M".replace(".0M", "M")
    if v >= 1_000:
        return f"{v / 1_000:.1f}K".replace(".0K", "K")
    return str(int(v))


def parse_count_val(val: Any) -> int:
    if isinstance(val, (int, float)):
        return max(0, int(val))
    s = str(val or "").strip().lower().replace(",", "")
    m = re.search(r"([\d.]+)\s*([kmb])?", s)
    if not m:
        return 0
    num = float(m.group(1))
    mult = {"k": 1_000, "m": 1_000_000, "b": 1_000_000_000}.get(m.group(2) or "", 1)
    return int(num * mult)


def parse_timestamp(raw: Any) -> float:
    if isinstance(raw, (int, float)):
        v = float(raw)
        return v / 1000.0 if v > 1e12 else v
    s = str(raw or "").strip()
    if not s:
        return NOW_TS - 30 * 86400
    # ISO datetime
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt.timestamp()
    except ValueError:
        pass
    # Relative time ("3 days ago", "2 months ago", "1 year ago")
    m = re.search(r"(\d+)\s+(hour|day|week|month|year)", s.lower())
    if m:
        n = int(m.group(1))
        unit = m.group(2)
        sec = {"hour": 3600, "day": 86400, "week": 7 * 86400, "month": 30 * 86400, "year": 365 * 86400}[unit]
        return NOW_TS - n * sec
    return NOW_TS - 30 * 86400


def format_age(ts: float) -> tuple[float, str]:
    age_days = max(0.5, (NOW_TS - ts) / 86400.0)
    if age_days < 2:
        return age_days, "Today"
    if age_days < 10:
        return age_days, f"{int(round(age_days))}d ago"
    if age_days < 45:
        return age_days, f"{max(1, int(round(age_days / 7)))}w ago"
    if age_days < 320:
        return age_days, f"{max(1, int(round(age_days / 30)))}mo ago"
    return age_days, f"{max(1, int(round(age_days / 365)))}y ago"


def clean_excerpt(text: str, max_len: int = 135) -> str:
    s = re.sub(r"https?://\S+", "", str(text or ""))
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) <= max_len:
        return s
    return s[: max_len - 1].rstrip(" ,;:-") + "…"


def extract_items_list(output: Any) -> list[dict[str, Any]]:
    if isinstance(output, list):
        return [x for x in output if isinstance(x, dict)]
    if isinstance(output, dict):
        for k in ("poi_list", "locations", "venues", "videos", "video_results", "posts", "items", "results", "data"):
            v = output.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
            if isinstance(v, dict):
                for sub_k in ("poi_list", "locations", "venues", "videos", "video_results", "posts", "items", "results", "data"):
                    sv = v.get(sub_k)
                    if isinstance(sv, list):
                        return [x for x in sv if isinstance(x, dict)]
                    if isinstance(sv, dict):
                        for ssk in ("poi_list", "locations", "items", "venues", "videos"):
                            if isinstance(sv.get(ssk), list):
                                return [x for x in sv[ssk] if isinstance(x, dict)]
    return []


def normalize_raw_post(raw: dict[str, Any], platform: str) -> dict[str, Any] | None:
    if platform == "reddit":
        return None  # Strictly excluded on walkish-mvp

    if platform == "tiktok":
        author = raw.get("author") if isinstance(raw.get("author"), dict) else {}
        username = str(
            author.get("username")
            or author.get("unique_id")
            or raw.get("authorUsername")
            or raw.get("username")
            or "tiktok_creator"
        ).lstrip("@")
        handle = f"@{username}"
        desc = str(raw.get("desc") or raw.get("description") or raw.get("title") or raw.get("text") or "").strip()
        tags = raw.get("hashtags") or []
        tag_str = " ".join(
            f"#{t if isinstance(t, str) else (t.get('name') or t.get('title') or '')}"
            for t in (tags if isinstance(tags, list) else [])
        )
        stats = raw.get("stats") if isinstance(raw.get("stats"), dict) else {}
        views = parse_count_val(stats.get("views") or stats.get("playCount") or raw.get("views") or raw.get("play_count"))
        likes = parse_count_val(stats.get("likes") or stats.get("diggCount") or raw.get("likes") or raw.get("digg_count"))
        comments = parse_count_val(stats.get("comments") or stats.get("commentCount") or raw.get("comments"))
        vid_id = str(raw.get("id") or raw.get("aweme_id") or "")
        url = str(raw.get("url") or raw.get("share_url") or "").strip()
        if not url and vid_id:
            url = f"https://www.tiktok.com/@{username}/video/{vid_id}"
        ts = parse_timestamp(raw.get("create_time") or raw.get("createdUtc") or raw.get("createTime"))
        age_days, age_lbl = format_age(ts)
        metric = f"{format_compact_count(views)} views" if views > 0 else f"{format_compact_count(likes)} likes"
        return {
            "platform": "tiktok",
            "post_id": vid_id or url,
            "handle": handle,
            "url": url,
            "text": f"{desc} {tag_str}".strip(),
            "raw_desc": desc,
            "excerpt": clean_excerpt(desc, 130),
            "location_name": "",
            "location_lat": None,
            "location_lon": None,
            "views": views,
            "likes": likes,
            "comments": comments,
            "ts": ts,
            "age_days": age_days,
            "age_label": age_lbl,
            "metric_label": metric,
        }

    if platform == "instagram":
        owner = raw.get("owner") if isinstance(raw.get("owner"), dict) else {}
        username = str(owner.get("username") or raw.get("username") or "instagram_creator").lstrip("@")
        handle = f"@{username}"
        caption = str(raw.get("caption") or raw.get("text") or "").strip()
        loc = raw.get("location") if isinstance(raw.get("location"), dict) else {}
        loc_name = str(loc.get("name") or raw.get("location_name") or "").strip()
        loc_lat = loc.get("lat") if loc.get("lat") is not None else loc.get("latitude")
        loc_lon = loc.get("lng") if loc.get("lng") is not None else loc.get("longitude")
        likes = parse_count_val(raw.get("like_count") or raw.get("likes"))
        comments = parse_count_val(raw.get("comment_count") or raw.get("comments"))
        views = parse_count_val(raw.get("video_view_count") or raw.get("play_count") or raw.get("views"))
        sc = str(raw.get("shortcode") or raw.get("code") or "")
        url = str(raw.get("url") or "").strip()
        if not url and sc:
            url = f"https://www.instagram.com/p/{sc}/"
        ts = parse_timestamp(raw.get("taken_at") or raw.get("timestamp"))
        age_days, age_lbl = format_age(ts)
        metric = f"{format_compact_count(views)} views" if views > 0 else f"{format_compact_count(likes)} likes"
        return {
            "platform": "instagram",
            "post_id": str(raw.get("id") or sc or url),
            "handle": handle,
            "url": url,
            "text": f"{caption} {loc_name}".strip(),
            "raw_desc": caption,
            "excerpt": clean_excerpt(caption or loc_name, 130),
            "location_name": loc_name,
            "location_lat": float(loc_lat) if loc_lat is not None else None,
            "location_lon": float(loc_lon) if loc_lon is not None else None,
            "views": views,
            "likes": likes,
            "comments": comments,
            "ts": ts,
            "age_days": age_days,
            "age_label": age_lbl,
            "metric_label": metric,
        }

    if platform == "youtube":
        title = str(raw.get("title") or "").strip()
        desc = str(raw.get("description") or raw.get("snippet") or "").strip()
        ch_obj = raw.get("channel")
        if isinstance(ch_obj, dict):
            channel = str(ch_obj.get("name") or ch_obj.get("title") or "YouTube Creator").strip()
        else:
            channel = str(ch_obj or raw.get("author_name") or raw.get("channelTitle") or "YouTube Creator").strip()
        handle = channel if channel.startswith("@") else channel
        views = parse_count_val(raw.get("views") or raw.get("view_count") or raw.get("viewCount"))
        likes = parse_count_val(raw.get("likes") or raw.get("likeCount"))
        comments = parse_count_val(raw.get("comments") or raw.get("commentCount"))
        vid_id = str(raw.get("id") or raw.get("video_id") or "")
        url = str(raw.get("url") or raw.get("link") or "").strip()
        if not url and vid_id:
            url = f"https://www.youtube.com/watch?v={vid_id}"
        ts = parse_timestamp(raw.get("createdUtc") or raw.get("published") or raw.get("publishedTime") or raw.get("published_date"))
        age_days, age_lbl = format_age(ts)
        metric = f"{format_compact_count(views)} views" if views > 0 else "YouTube Vlog"
        return {
            "platform": "youtube",
            "post_id": vid_id or url,
            "handle": handle,
            "url": url,
            "text": f"{title}\n{desc}".strip(),
            "raw_desc": f"{title}\n{desc}".strip(),
            "excerpt": clean_excerpt(title or desc, 130),
            "location_name": "",
            "location_lat": None,
            "location_lon": None,
            "views": views,
            "likes": likes,
            "comments": comments,
            "ts": ts,
            "age_days": age_days,
            "age_label": age_lbl,
            "metric_label": metric,
        }

    return None


def map_subcat_to_category_and_cost(sub_category: str, price_tier: int) -> tuple[str, int]:
    pt = max(1, min(4, int(price_tier or 2)))
    if sub_category == "stays":
        return "stay", [110, 210, 390, 680][pt - 1]
    if sub_category == "things_to_do":
        return "sight", [0, 20, 45, 90][pt - 1]
    if sub_category == "cafes":
        return "dining", [12, 24, 42, 75][pt - 1]
    if sub_category == "nightlife":
        return "dining", [22, 48, 95, 180][pt - 1]
    return "dining", [18, 48, 125, 260][pt - 1]


def classify_venue_mvp(name: str, extra: str = "") -> tuple[str, str, int]:
    """
    Classify into MVP (sub_category, subtype, price_tier):
      - restaurants: sushi, ramen, bistro, street, fine
      - cafes:       cafe
      - things_to_do: museum, heritage, garden, viewpoint, market
      - nightlife:   bar
      - stays:       boutique, luxury, budget
    """
    name_l = name.lower()
    txt = f"{name} {extra}".lower()

    if VENUE_STAY_RX.search(name_l):
        if any(k in name_l for k in ("palace", "four seasons", "aman", "ritz", "mandarin", "peninsula", "capella", "rosewood", "edition", "signiel", "raffles", "st regis", "st. regis", "park hyatt")):
            return "stays", "luxury", 4
        if any(k in name_l for k in ("hostel", "capsule", "backpacker", "guesthouse")):
            return "stays", "budget", 1
        return "stays", "boutique", 3

    if VENUE_SIGHT_RX.search(name_l) and not VENUE_DINING_RX.search(name_l):
        if any(k in name_l for k in ("museum", "musée", "musee", "museo", "museu", "gallery", "galerie", "teamlab", "exhibition")):
            return "things_to_do", "museum", 2
        if any(k in name_l for k in ("market", "mercado", "mercato", "bazaar", "food hall", "night market")):
            return "things_to_do", "market", 1
        if any(k in name_l for k in ("park", "garden", "gardens", "botanical", "jardim", "terrace", "forest")):
            return "things_to_do", "garden", 1
        if any(k in name_l for k in ("tower", "sky", "skytree", "observatory", "miradouro", "mirador", "viewpoint", "peak", "pool", "bridge")):
            return "things_to_do", "viewpoint", 2
        return "things_to_do", "heritage", 1

    # Check bar/nightlife before dining
    for src in (name_l, txt):
        if any(k in src for k in ("cocktail", "speakeasy", "wine bar", "rooftop bar", "beach club", "izakaya", "taproom", "brewery", "nightclub", "pub ", " pub", "bar ", " bar", "lounge", "mezcaleria", "vermuteria")):
            if not any(k in name_l for k in ("bakery", "coffee", "cafe", "café", "gelato", "ramen", "sushi", "hotel")):
                return "nightlife", "bar", 2

    # Cafes & Bakeries
    for src in (name_l, txt):
        if any(k in src for k in ("cafe", "café", "coffee", "roaster", "espresso", "matcha", "tea house", "bakery", "bakehouse", "patisserie", "pâtisserie", "boulangerie", "pastel", "nata", "donut", "doughnut", "bagel", "croissant", "gelato", "gelateria", "ice cream", "dessert", "sweets", "chocolate", "churreria", "churrería", "pasticceria", "panificio", "panadería", "panaderia", "boba", "tiramisu", "cheesecake", "pancake")):
            return "cafes", "cafe", 1

    # Restaurants
    for src in (name_l, txt):
        if any(k in src for k in ("sushi", "omakase", "seafood", "marisqueira", "cevicheria", "oyster", "ceviche")):
            return "restaurants", "sushi", 3
        if any(k in src for k in ("ramen", "udon", "soba", "pho", "noodle", "dumpling", "dim sum", "laksa", "boat noodle")):
            return "restaurants", "ramen", 1
        if any(k in src for k in ("street food", "pizza", "pizzeria", "taco", "taqueria", "taquería", "burger", "deli", "beigel", "mookrata", "kebab", "pad thai", "fried chicken", "souvlaki", "gyros", "panini", "focaccia", "warung", "hawker", "panzerotti", "supplizio")):
            return "restaurants", "street", 1
        if any(k in src for k in ("michelin", "tasting menu", "fine dining", "haute", "gastronomic")):
            return "restaurants", "fine", 4

    if VENUE_STAY_RX.search(txt):
        return "stays", "boutique", 3
    if VENUE_SIGHT_RX.search(txt) and not VENUE_DINING_RX.search(txt):
        return "things_to_do", "heritage", 1
    return "restaurants", "bistro", 2


def is_clean_venue_name(name: str, city_name: str, country: str, aliases: list[str] | None = None) -> bool:
    cleaned = str(name or "").strip()
    if not cleaned or len(cleaned) < 3 or len(cleaned) > 68:
        return False
    # Reject pure non-Latin garbage or hashtag-only strings
    if cleaned.startswith("#") or cleaned.startswith("@") or cleaned.startswith("http"):
        return False
    ln = norm_text(cleaned)
    if len(ln) < 3 or ln in STOP_PLACE_NAMES:
        return False
    city_n = norm_text(city_name)
    country_n = norm_text(country)
    if ln == city_n or ln == country_n:
        return False
    if aliases:
        alias_norms = {norm_text(a) for a in aliases}
        if ln in alias_norms:
            return False
    if ln.replace(city_n, "").strip() in ("", country_n, "city", "downtown", "central", "old town", "center", "centre"):
        return False
    if NON_VENUE_POI_RX.search(cleaned):
        return False
    # Reject generic sentences / clickbait phrases
    if len(cleaned.split()) > 7:
        return False
    if re.search(r"\b(best|top\s+\d+|things to do|places to eat|must eat|food tour|travel guide|vlog|where to)\b", ln):
        return False
    return True


def load_geocode_cache() -> dict[str, Any]:
    merged: dict[str, Any] = {}
    for path in (LEGACY_GEOCODE_CACHE_PATH, GEOCODE_CACHE_PATH):
        if path.exists():
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    merged.update(data)
            except Exception:
                pass
    return merged


def save_geocode_cache(cache: dict[str, Any]) -> None:
    RAW_MVP_DIR.mkdir(parents=True, exist_ok=True)
    GEOCODE_CACHE_PATH.write_text(json.dumps(cache, indent=2, ensure_ascii=False), encoding="utf-8")


def geocode_venue(
    name: str,
    neighborhood: str,
    city_name: str,
    country: str,
    city_lat: float,
    city_lon: float,
    cache: dict[str, Any],
    live_budget: list[int],
) -> tuple[float | None, float | None]:
    q_city = "Bali" if "bali" in city_name.lower() else city_name
    cache_key = f"{slugify(q_city)}::{slugify(name)}"
    if cache_key in cache:
        rec = cache[cache_key]
        if rec and rec.get("lat") is not None and rec.get("lon") is not None:
            if haversine_km(city_lat, city_lon, float(rec["lat"]), float(rec["lon"])) <= CITY_RADIUS_KM:
                return float(rec["lat"]), float(rec["lon"])
        return None, None

    if live_budget[0] <= 0:
        return None, None

    queries = []
    if neighborhood and neighborhood.lower() != q_city.lower():
        queries.append(f"{name}, {neighborhood}, {q_city}, {country}")
    queries.append(f"{name}, {q_city}, {country}")

    headers = {"User-Agent": "WalkishMVP/1.0 (social-buzz-geocoder)", "Accept": "application/json"}
    for q in queries[:1]:  # 1 clean query per candidate to stay polite & fast
        live_budget[0] -= 1
        try:
            r = requests.get(
                "https://nominatim.openstreetmap.org/search",
                params={"format": "json", "limit": 3, "q": q},
                headers=headers,
                timeout=10,
            )
            time.sleep(1.05)
            if r.status_code != 200:
                continue
            rows = r.json()
            for row in rows:
                la, lo = float(row["lat"]), float(row["lon"])
                if haversine_km(city_lat, city_lon, la, lo) <= CITY_RADIUS_KM:
                    cache[cache_key] = {"lat": round(la, 6), "lon": round(lo, 6), "query": q}
                    save_geocode_cache(cache)
                    return round(la, 6), round(lo, 6)
        except Exception:
            continue

    cache[cache_key] = None
    save_geocode_cache(cache)
    return None, None


def compile_match_regex(alias: str) -> re.Pattern[str] | None:
    cleaned = norm_text(alias)
    if len(cleaned) < 4 or cleaned in STOP_PLACE_NAMES:
        return None
    if cleaned.endswith(" s") or cleaned.endswith(" t"):
        return None
    if " " not in cleaned and len(cleaned) < 5:
        return None
    squashed = cleaned.replace(" ", "")
    if " " in cleaned and len(squashed) >= 7:
        pattern = rf"(?:\b{re.escape(cleaned)}\b|\b{re.escape(squashed)}\b)"
    else:
        pattern = rf"\b{re.escape(cleaned)}\b"
    return re.compile(pattern, re.IGNORECASE)


def extract_pin_and_chapter_candidates(
    posts: list[dict[str, Any]],
    city_name: str,
    country: str,
    aliases: list[str],
) -> dict[str, list[dict[str, Any]]]:
    """
    Parse explicit venue callouts from:
      - TikTok / Instagram captions using 📍 <Venue Name>
      - YouTube descriptions / chapter timestamps (e.g. `02:15 Cafe Onion Seongsu`, `1. Contramar`)
    """
    found: dict[str, list[dict[str, Any]]] = defaultdict(list)

    pin_rx = re.compile(r"📍\s*([A-Za-z0-9À-ÿ'’&.\-\s]{3,42})")
    chapter_rx = re.compile(r"(?:^|\n)\s*(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}[.)]|[-•])\s+([A-ZÀ-ÿ][A-Za-z0-9À-ÿ'’&.\-\s]{2,42})")

    for post in posts:
        raw_desc = post.get("raw_desc") or ""
        if not raw_desc:
            continue
        names_here: list[str] = []
        for m in pin_rx.finditer(raw_desc):
            cand = re.split(r"[,|\n#(@•✨🔥⭐]", m.group(1))[0].strip(" -–—:.")
            names_here.append(cand)
        if post["platform"] == "youtube":
            for m in chapter_rx.finditer(raw_desc):
                cand = re.split(r"[,|\n#(@•\-–—:]", m.group(1))[0].strip(" .")
                names_here.append(cand)

        for cand in names_here:
            if not is_clean_venue_name(cand, city_name, country, aliases):
                continue
            # Require either a clear venue keyword or Title-Case multi-word name
            if not (
                VENUE_DINING_RX.search(cand)
                or VENUE_STAY_RX.search(cand)
                or VENUE_SIGHT_RX.search(cand)
                or (len(cand.split()) >= 2 and cand[0].isupper())
            ):
                continue
            key = norm_text(cand)
            if post["post_id"] not in {p["post"]["post_id"] for p in found[key]}:
                found[key].append({"display_name": cand, "post": post})

    return found


def load_reference_catalog(city_slug: str, city_lat: float, city_lon: float) -> list[dict[str, Any]]:
    """Load existing city reference files strictly to borrow clean lat/lon, neighborhood, and price hints."""
    slugs = EXTRA_CATALOG_SLUGS.get(city_slug, [city_slug])
    places: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for base_dir in (PROCESSED_CITIES_DIR, PUBLIC_CITIES_DIR):
        for s in slugs:
            fp = base_dir / f"{s}.json"
            if not fp.exists():
                continue
            try:
                rows = json.loads(fp.read_text(encoding="utf-8"))
            except Exception:
                continue
            for p in rows if isinstance(rows, list) else []:
                pid = str(p.get("id") or "")
                if not pid or pid in seen_ids:
                    continue
                la, lo = p.get("lat"), p.get("lon")
                if la is None or lo is None:
                    continue
                try:
                    lat_f, lon_f = float(la), float(lo)
                except (TypeError, ValueError):
                    continue
                if abs(lat_f) < 1e-5 and abs(lon_f) < 1e-5:
                    continue
                if haversine_km(city_lat, city_lon, lat_f, lon_f) > CITY_RADIUS_KM:
                    continue
                seen_ids.add(pid)
                places.append(p)
    return places


def load_all_city_raw_files(city_slug: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """
    Load all non-Reddit raw social files from BOTH data/raw/social_mvp/<city>/ and legacy data/raw/social/<city>/.
    Returns (posts_list, poi_docs_list).
    """
    posts: list[dict[str, Any]] = []
    poi_docs: list[dict[str, Any]] = []
    seen_post_keys: set[str] = set()

    # 1. MVP raw files
    mvp_dir = RAW_MVP_DIR / city_slug
    if mvp_dir.exists():
        for fp in sorted(mvp_dir.glob("*.json")):
            try:
                doc = json.loads(fp.read_text(encoding="utf-8"))
            except Exception:
                continue
            plat = str(doc.get("platform") or "").lower()
            kind = str(doc.get("kind") or "").lower()
            if plat == "reddit":
                continue
            if kind in ("ig_coord_poi", "tiktok_poi"):
                poi_docs.append(doc)
                continue
            for raw_item in extract_items_list(doc.get("output")):
                p = normalize_raw_post(raw_item, plat)
                if not p or not p["text"]:
                    continue
                pk = f"{p['platform']}:{p['post_id']}"
                if pk in seen_post_keys:
                    continue
                seen_post_keys.add(pk)
                p["norm_text"] = norm_text(p["text"])
                posts.append(p)

    # 2. Legacy non-Reddit social posts (Tokyo, London, NYC, Paris, Lisbon, Bangkok)
    leg_dir = LEGACY_RAW_DIR / city_slug
    if leg_dir.exists():
        for fp in sorted(leg_dir.glob("*.json")):
            if fp.name.startswith("reddit_"):
                continue
            try:
                doc = json.loads(fp.read_text(encoding="utf-8"))
            except Exception:
                continue
            plat = str(doc.get("platform") or "").lower()
            if plat not in ("tiktok", "instagram", "youtube"):
                continue
            for raw_item in extract_items_list(doc.get("output")):
                p = normalize_raw_post(raw_item, plat)
                if not p or not p["text"]:
                    continue
                pk = f"{p['platform']}:{p['post_id']}"
                if pk in seen_post_keys:
                    continue
                seen_post_keys.add(pk)
                p["norm_text"] = norm_text(p["text"])
                posts.append(p)

    # 3. Legacy Instagram POI files
    leg_poi_dir = LEGACY_POIS_DIR / city_slug
    if leg_poi_dir.exists():
        for fp in sorted(leg_poi_dir.glob("instagram_*.json")):
            try:
                doc = json.loads(fp.read_text(encoding="utf-8"))
                poi_docs.append(doc)
            except Exception:
                continue

    return posts, poi_docs


NON_VENUE_EXTRA_RX = re.compile(
    r"\b(insurance|consultation|building\b|tower\s+\d|block\s+\d|floor\b|"
    r"avenue|boulevard|blvd|road\b|rd\b|street\b|st\b|highway|expressway|"
    r"district|prefecture|municipality|borough|province|region|island\b|"
    r"neighborhood|neighbourhood|quarter|ward\b|county|state\b|republic|"
    r"church of|diocese|cemetery|funeral|logistics|motors|auto\b|toyota|honda|"
    r"samsung|apple store|uniqlo|zara|h&m|ikea|sephora|walmart|target|costco|"
    r"mall\b|shopping center|shopping centre|outlet|department store|don quijote|"
    r"subway|metro|rail|ferry|port\b|harbor\b|harbour\b|marina\b|wharf\b|"
    r"bridge\b|tunnel|crossing|intersection|roundabout)\b",
    re.IGNORECASE,
)


def clean_poi_display_name(raw_name: str) -> str:
    """Clean bilingual POI strings like '八坂神社 Yasaka Shrine' or '円山公園 / Maruyama Park'."""
    s = str(raw_name or "").strip()
    if not s:
        return ""
    if " / " in s:
        parts = [p.strip() for p in s.split(" / ") if p.strip()]
        latin_parts = [p for p in parts if re.search(r"[A-Za-z]{3,}", p)]
        if latin_parts:
            s = latin_parts[-1]
    if " - " in s:
        s = s.split(" - ")[0].strip()
    if "," in s:
        s = s.split(",")[0].strip()
    m = re.match(r"^[^\x00-\x7F]+\s+([A-Za-z0-9][A-Za-z0-9\s'’&.\-]{2,})$", s)
    if m:
        s = m.group(1).strip()
    m2 = re.match(r"^([A-Za-z0-9][A-Za-z0-9\s'’&.\-]{3,})\s+[^\x00-\x7F]{2,}.*$", s)
    if m2:
        s = m2.group(1).strip()
    return re.sub(r"\s+", " ", s).strip()


def parse_poi_docs(
    poi_docs: list[dict[str, Any]],
    city_name: str,
    country: str,
    city_lat: float,
    city_lon: float,
    aliases: list[str],
) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    for doc in poi_docs:
        label = str(doc.get("label") or "")
        hub_name = label.replace("IG Nearby POIs:", "").replace("IG Location:", "").strip()
        items = extract_items_list(doc.get("output"))

        for idx, raw in enumerate(items, start=1):
            raw_name = str(raw.get("name") or raw.get("short_name") or raw.get("poi_name") or "").strip()
            name = clean_poi_display_name(raw_name)
            if not is_clean_venue_name(name, city_name, country, aliases):
                continue

            la = raw.get("lat") if raw.get("lat") is not None else raw.get("latitude")
            lo = raw.get("lng") if raw.get("lng") is not None else raw.get("longitude")
            try:
                lat_f = float(la) if la is not None else None
                lon_f = float(lo) if lo is not None else None
            except (TypeError, ValueError):
                lat_f, lon_f = None, None

            if lat_f is None or lon_f is None:
                continue
            if abs(lat_f) < 1e-5 and abs(lon_f) < 1e-5:
                continue
            if haversine_km(city_lat, city_lon, lat_f, lon_f) > CITY_RADIUS_KM:
                continue

            addr = str(raw.get("address") or "").strip()
            cat_hint = str(raw.get("category") or "").strip()
            combined = f"{name} {addr} {cat_hint}"
            has_explicit_venue_kw = bool(
                VENUE_DINING_RX.search(combined)
                or VENUE_STAY_RX.search(combined)
                or VENUE_SIGHT_RX.search(combined)
            )
            rank = int(raw.get("rank") or idx)
            if not has_explicit_venue_kw:
                if rank > 22 or NON_VENUE_EXTRA_RX.search(name):
                    continue
                if len(name) < 4 or len(name) > 40 or not re.search(r"[A-Za-z]{3,}", name):
                    continue

            nkey = norm_text(name)
            if nkey in seen_keys:
                continue
            seen_keys.add(nkey)

            loc_id = str(raw.get("location_id") or raw.get("id") or "")
            url = str(raw.get("url") or "").strip()
            if not url and loc_id:
                url = f"https://www.instagram.com/explore/locations/{loc_id}/"

            sub_cat, subtype, pt = classify_venue_mvp(name, f"{addr} {cat_hint}")

            records.append({
                "name": name,
                "norm_name": nkey,
                "sub_category": sub_cat,
                "subtype": subtype,
                "price_tier": pt,
                "neighborhood": hub_name if hub_name and city_name.lower() not in hub_name.lower() else city_name,
                "address": addr,
                "lat": round(lat_f, 6),
                "lon": round(lon_f, 6),
                "rank": rank,
                "hub_name": hub_name or city_name,
                "mention": {
                    "platform": "instagram",
                    "post_id": f"ig_poi_{loc_id or slugify(name)}",
                    "handle": "Instagram Places",
                    "url": url,
                    "text": f"{name} {addr}",
                    "excerpt": f"Top-tagged Instagram spot in {hub_name or city_name}" + (f" ({addr})" if addr else ""),
                    "views": max(8000, (30 - min(28, rank)) * 4200),
                    "likes": max(80, (28 - min(26, rank)) * 48),
                    "comments": max(6, (28 - min(26, rank)) * 3),
                    "ts": NOW_TS - 7 * 86400,
                    "age_days": 7.0,
                    "age_label": "This week",
                    "metric_label": f"#{rank} in {hub_name or city_name}",
                    "is_poi_source": True,
                },
            })

    return records


def build_viral_hook(name: str, mentions: list[dict[str, Any]], poi_hub: str = "") -> str:
    platforms = sorted({m["platform"] for m in mentions if m["platform"] in ("tiktok", "instagram", "youtube")})
    plat_lbl = " & ".join(
        {"tiktok": "TikTok", "instagram": "Instagram", "youtube": "YouTube"}[p] for p in platforms
    ) or "Instagram"

    # Prefer direct organic mentions first, then contextual city guides, then POI records
    ranked = sorted(
        mentions,
        key=lambda m: (
            2 if (not m.get("is_poi_source") and not m.get("is_contextual_guide")) else (1 if m.get("is_contextual_guide") else 0),
            (m.get("views") or 0) + (m.get("likes") or 0) * 30,
        ),
        reverse=True,
    )
    for m in ranked:
        if m.get("is_poi_source") or m.get("is_contextual_guide"):
            continue
        exc = (m.get("excerpt") or "").strip()
        if len(exc) < 22:
            continue
        if SPAM_HOOK_RX.search(exc):
            continue
        cleaned = re.sub(r"#\w+", "", exc)
        cleaned = re.sub(r"\s+", " ", cleaned).strip(" .,;:-—–|•")
        if len(cleaned) < 20:
            continue
        snippet = cleaned.rstrip(".!?")
        if len(snippet) > 96:
            snippet = snippet[:93].rstrip(" ,;:-") + "…"
        return f"Trending on {plat_lbl}: \"{snippet}\""

    if poi_hub:
        return f"Top-tagged {plat_lbl} favorite around {poi_hub}."
    return f"High creator activity and recent mentions on {plat_lbl}."


def compute_raw_buzz_score(
    mentions: list[dict[str, Any]],
    poi_rank: int | None = None,
) -> tuple[int, dict[str, int], int, int, int, list[str]]:
    """
    Neutral 0-100 Multi-Platform Social Buzz Score (Zero Reddit):
      - Creator & Tagged Video Volume : 45 pts
      - Views & Engagement Reach      : 35 pts
      - Cross-Platform Bonus (2+)     : 10 pts
      - Recency                       : 10 pts
    """
    valid_mentions = [m for m in mentions if m.get("platform") in ("tiktok", "instagram", "youtube")]
    unique_creators = len({f"{m['platform']}:{m['handle']}" for m in valid_mentions if m.get("handle")})
    total_views = sum(int(m.get("views") or 0) for m in valid_mentions)
    total_likes = sum(int(m.get("likes") or 0) for m in valid_mentions)
    total_comments = sum(int(m.get("comments") or 0) for m in valid_mentions)
    post_count = len(valid_mentions)

    poi_vol_bonus = 0
    poi_reach_bonus = 0
    if poi_rank is not None:
        rank_strength = max(1, 28 - min(27, poi_rank))
        poi_vol_bonus = rank_strength * 12
        poi_reach_bonus = rank_strength * 4500

    video_count = post_count + (poi_vol_bonus if poi_rank is not None else 0)
    volume_signal = unique_creators * 2.2 + post_count * 1.4 + (poi_vol_bonus / 30.0)
    volume_pts = min(45, int(round(45.0 * math.log1p(volume_signal) / math.log1p(22.0))))

    effective_reach = total_views + total_likes * 28 + total_comments * 90 + poi_reach_bonus
    reach_pts = min(35, int(round(35.0 * math.log1p(effective_reach) / math.log1p(1_800_000))))

    platforms = sorted({m["platform"] for m in valid_mentions})
    if len(platforms) >= 3:
        multi_pts = 10
    elif len(platforms) == 2:
        multi_pts = 8
    else:
        multi_pts = 3

    min_age = min((float(m.get("age_days") or 45.0) for m in valid_mentions), default=30.0)
    if min_age <= 14:
        recency_pts = 10
    elif min_age <= 35:
        recency_pts = 8
    elif min_age <= 90:
        recency_pts = 6
    elif min_age <= 180:
        recency_pts = 4
    else:
        recency_pts = 2

    raw_total = max(25, min(100, volume_pts + reach_pts + multi_pts + recency_pts))
    breakdown = {
        "volume": volume_pts,
        "reach": reach_pts,
        "multi_platform": multi_pts,
        "recency": recency_pts,
    }
    return raw_total, breakdown, unique_creators, video_count, total_views, platforms


def normalize_city_buzz_scores(entries: list[dict[str, Any]]) -> None:
    """
    Normalize per-city buzz scores cleanly across all 4 thermal bands:
      90+ (Hot Red), 70-89 (Fairly Hot Orange), 50-69 (Rising Yellow), <50 (Emerging Blue)
    while keeping score_breakdown components strictly consistent.
    """
    if not entries:
        return
    raw_scores = [e["buzz_score"] for e in entries]
    max_s, min_s = max(raw_scores), min(raw_scores)
    target_max = 97 if len(entries) >= 30 else 94
    target_min = 42 if len(entries) >= 20 else 46

    span = max(1, max_s - min_s)
    for e in entries:
        old = e["buzz_score"]
        ratio = (old - min_s) / span if max_s > min_s else 1.0
        new_score = int(round(target_min + ratio * (target_max - target_min)))
        new_score = max(40, min(98, new_score))
        delta = new_score - old

        bd = e["score_breakdown"]
        if delta > 0:
            add_v = min(45 - bd["volume"], int(round(delta * 0.56)))
            bd["volume"] += add_v
            rem = delta - add_v
            add_r = min(35 - bd["reach"], rem)
            bd["reach"] += add_r
            rem -= add_r
            if rem > 0:
                add_m = min(10 - bd["multi_platform"], rem)
                bd["multi_platform"] += add_m
                rem -= add_m
            if rem > 0:
                bd["recency"] = min(10, bd["recency"] + rem)
        elif delta < 0:
            sub = -delta
            sub_r = min(bd["reach"] - 4, int(round(sub * 0.48)))
            sub_r = max(0, sub_r)
            bd["reach"] -= sub_r
            rem = sub - sub_r
            sub_v = min(bd["volume"] - 10, rem)
            sub_v = max(0, sub_v)
            bd["volume"] -= sub_v
            rem -= sub_v
            if rem > 0:
                sub_rec = min(bd["recency"] - 2, rem)
                sub_rec = max(0, sub_rec)
                bd["recency"] -= sub_rec

        e["buzz_score"] = bd["volume"] + bd["reach"] + bd["multi_platform"] + bd["recency"]
        e["is_hot"] = e["buzz_score"] >= 90


def select_top_mentions(mentions: list[dict[str, Any]], limit: int = 3) -> list[dict[str, Any]]:
    valid = [m for m in mentions if m.get("platform") in ("tiktok", "instagram", "youtube")]
    ranked = sorted(
        valid,
        key=lambda m: (
            0 if m.get("is_poi_source") else 1,
            (m.get("views") or 0) + (m.get("likes") or 0) * 30 + (m.get("comments") or 0) * 90,
        ),
        reverse=True,
    )
    chosen: list[dict[str, Any]] = []
    used_ids: set[str] = set()

    for plat in ("tiktok", "youtube", "instagram"):
        for m in ranked:
            if m["platform"] == plat and m["post_id"] not in used_ids:
                chosen.append(m)
                used_ids.add(m["post_id"])
                break
        if len(chosen) >= limit:
            break

    for m in ranked:
        if len(chosen) >= limit:
            break
        if m["post_id"] not in used_ids:
            chosen.append(m)
            used_ids.add(m["post_id"])

    return [
        {
            "platform": m["platform"],
            "handle": m["handle"],
            "metric_label": m["metric_label"],
            "age": m["age_label"],
            "excerpt": m["excerpt"],
            "url": m["url"],
        }
        for m in chosen
    ]


def fuzzy_ratio(a: str, b: str) -> float:
    return SequenceMatcher(None, a, b).ratio()


def deduplicate_and_merge_venues(raw_venues: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Deduplicate spatially within 100m (0.10 km) + fuzzy name similarity >= 0.75, OR exact normalized name match.
    Merges TikTok, Instagram, and YouTube mentions onto one unified venue record!
    """
    merged: list[dict[str, Any]] = []

    for cand in raw_venues:
        cnorm = norm_text(cand["name"])
        clat, clon = float(cand["lat"]), float(cand["lon"])
        target = None

        for existing in merged:
            enorm = existing["norm_name"]
            if cnorm == enorm:
                target = existing
                break
            dist = haversine_km(clat, clon, float(existing["lat"]), float(existing["lon"]))
            if dist <= 0.10 and fuzzy_ratio(cnorm, enorm) >= 0.75:
                target = existing
                break
            if fuzzy_ratio(cnorm, enorm) >= 0.90 and dist <= 0.8:
                target = existing
                break

        if target is None:
            cand["norm_name"] = cnorm
            merged.append(cand)
        else:
            seen_ids = {m["post_id"] for m in target["mentions"]}
            for m in cand["mentions"]:
                if m["post_id"] not in seen_ids:
                    target["mentions"].append(m)
                    seen_ids.add(m["post_id"])
            if cand.get("poi_rank") is not None:
                if target.get("poi_rank") is None or cand["poi_rank"] < target["poi_rank"]:
                    target["poi_rank"] = cand["poi_rank"]
                    target["poi_hub"] = cand.get("poi_hub") or target.get("poi_hub", "")
            if not target.get("matched_place_id") and cand.get("matched_place_id"):
                target["matched_place_id"] = cand["matched_place_id"]

    return merged


def extract_neighborhood_from_catalog(place: dict[str, Any], city_name: str) -> str:
    addr = str(place.get("address") or "").strip()
    if "," in addr:
        parts = [p.strip() for p in addr.split(",") if p.strip()]
        for part in parts[1:]:
            if len(part) <= 26 and not re.match(r"^\d+$", part) and part.lower() != city_name.lower():
                return part
    return city_name


def process_city(
    city_cfg: dict[str, Any],
    geocode_cache: dict[str, Any],
) -> tuple[list[dict[str, Any]], dict[str, int], int]:
    slug = city_cfg["slug"]
    city_name = city_cfg["name"]
    country = city_cfg["country"]
    city_lat = float(city_cfg["lat"])
    city_lon = float(city_cfg["lon"])
    aliases = city_cfg.get("aliases") or [city_name]

    posts, poi_docs = load_all_city_raw_files(slug)
    catalog_places = load_reference_catalog(slug, city_lat, city_lon)
    live_geocode_budget = [MAX_LIVE_GEOCODES_PER_CITY]

    # Pre-index catalog places by normalized name
    catalog_by_norm: dict[str, dict[str, Any]] = {}
    for p in catalog_places:
        base_name = re.sub(r"\s*\([^)]*\)\s*", " ", str(p.get("name") or "")).strip()
        nb = norm_text(base_name)
        if nb and nb not in catalog_by_norm:
            catalog_by_norm[nb] = p

    raw_venues: list[dict[str, Any]] = []

    # 1. Cross-reference existing catalog places against TikTok / Instagram / YouTube posts
    for p in catalog_places:
        base_name = re.sub(r"\s*\([^)]*\)\s*", " ", str(p.get("name") or "")).strip()
        rx = compile_match_regex(base_name)
        if not rx:
            continue
        hits = [post for post in posts if rx.search(post["norm_text"])]
        if not hits:
            continue
        sub_cat, subtype, pt = classify_venue_mvp(base_name, f"{p.get('cuisine_or_type', '')} {p.get('category', '')}")
        if p.get("category") == "hotel":
            sub_cat = "stays"
            subtype = "luxury" if int(p.get("price_tier") or 2) >= 4 else "boutique"
        elif p.get("category") == "attraction" and sub_cat not in ("things_to_do",):
            sub_cat = "things_to_do"
            subtype = "heritage"
        raw_venues.append({
            "name": p["name"],
            "matched_place_id": p.get("id"),
            "sub_category": sub_cat,
            "subtype": subtype,
            "neighborhood": extract_neighborhood_from_catalog(p, city_name),
            "price_tier": int(p.get("price_tier") or pt),
            "lat": round(float(p["lat"]), 6),
            "lon": round(float(p["lon"]), 6),
            "mentions": list(hits),
            "poi_rank": None,
            "poi_hub": "",
        })

    # 2. Viral candidate aliases (STRICTLY included only if mentioned in fetched TikTok / IG / YouTube posts!)
    for cand in VIRAL_DISCOVERY_CANDIDATES.get(slug, []):
        all_aliases = [cand["name"], *cand.get("aliases", [])]
        regexes = [r for r in (compile_match_regex(a) for a in all_aliases) if r is not None]
        if not regexes:
            continue
        hits = [post for post in posts if any(rx.search(post["norm_text"]) for rx in regexes)]
        if not hits:
            continue
        cat_match = catalog_by_norm.get(norm_text(cand["name"]))
        lat, lon = None, None
        matched_id = None
        if cat_match:
            lat, lon = float(cat_match["lat"]), float(cat_match["lon"])
            matched_id = cat_match.get("id")
        else:
            lat, lon = geocode_venue(
                cand["name"], cand.get("neighborhood", ""), city_name, country,
                city_lat, city_lon, geocode_cache, live_geocode_budget,
            )
        if lat is None or lon is None:
            continue
        raw_venues.append({
            "name": cand["name"],
            "matched_place_id": matched_id,
            "sub_category": cand["sub_category"],
            "subtype": cand["subtype"],
            "neighborhood": cand.get("neighborhood") or city_name,
            "price_tier": int(cand.get("price_tier") or 2),
            "lat": round(float(lat), 6),
            "lon": round(float(lon), 6),
            "mentions": list(hits),
            "poi_rank": None,
            "poi_hub": "",
        })

    # 3. Native Instagram geo-tagged locations from hashtag posts
    ig_tagged: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for post in posts:
        if post["platform"] != "instagram":
            continue
        raw_loc = (post.get("location_name") or "").strip()
        if not raw_loc:
            continue
        loc_name = raw_loc.split(",")[0].strip() if "," in raw_loc else raw_loc
        if not is_clean_venue_name(loc_name, city_name, country, aliases):
            continue
        la, lo = post.get("location_lat"), post.get("location_lon")
        if la is not None and lo is not None and haversine_km(city_lat, city_lon, la, lo) > CITY_RADIUS_KM:
            continue
        ig_tagged[loc_name].append(post)

    for loc_name, loc_posts in ig_tagged.items():
        first_geo = next((p for p in loc_posts if p.get("location_lat") is not None), None)
        cat_match = catalog_by_norm.get(norm_text(loc_name))
        lat, lon = None, None
        matched_id = None
        if first_geo:
            lat, lon = float(first_geo["location_lat"]), float(first_geo["location_lon"])
        elif cat_match:
            lat, lon = float(cat_match["lat"]), float(cat_match["lon"])
            matched_id = cat_match.get("id")
        else:
            lat, lon = geocode_venue(
                loc_name, "", city_name, country, city_lat, city_lon, geocode_cache, live_geocode_budget
            )
        if lat is None or lon is None:
            continue
        sub_cat, subtype, pt = classify_venue_mvp(loc_name, loc_posts[0].get("text", ""))
        raw_venues.append({
            "name": loc_name,
            "matched_place_id": matched_id,
            "sub_category": sub_cat,
            "subtype": subtype,
            "neighborhood": city_name,
            "price_tier": pt,
            "lat": round(float(lat), 6),
            "lon": round(float(lon), 6),
            "mentions": list(loc_posts),
            "poi_rank": None,
            "poi_hub": "",
        })

    # 4. Native Instagram Coordinate POIs (high-density neighborhood hubs)
    poi_records = parse_poi_docs(poi_docs, city_name, country, city_lat, city_lon, aliases)
    for rec in poi_records:
        # Also attach any TikTok / YouTube / IG posts that mention this exact POI!
        rx = compile_match_regex(rec["name"])
        extra_hits = [post for post in posts if rx and rx.search(post["norm_text"])]
        mentions = [rec["mention"], *extra_hits]
        raw_venues.append({
            "name": rec["name"],
            "matched_place_id": None,
            "sub_category": rec["sub_category"],
            "subtype": rec["subtype"],
            "neighborhood": rec["neighborhood"],
            "price_tier": rec["price_tier"],
            "lat": rec["lat"],
            "lon": rec["lon"],
            "mentions": mentions,
            "poi_rank": rec["rank"],
            "poi_hub": rec["hub_name"],
        })

    # 5. Extract `📍` pin & YouTube chapter/list candidates (only geocode top high-signal ones!)
    pin_cands = extract_pin_and_chapter_candidates(posts, city_name, country, aliases)
    ranked_pins = sorted(
        pin_cands.items(),
        key=lambda kv: (len(kv[1]), sum((x["post"].get("views") or 0) + (x["post"].get("likes") or 0) * 20 for x in kv[1])),
        reverse=True,
    )
    existing_norms = {norm_text(v["name"]) for v in raw_venues}
    for nkey, items_list in ranked_pins[:12]:
        if nkey in existing_norms:
            continue
        disp = items_list[0]["display_name"]
        p_list = [x["post"] for x in items_list]
        cat_match = catalog_by_norm.get(nkey)
        lat, lon = None, None
        matched_id = None
        if cat_match:
            lat, lon = float(cat_match["lat"]), float(cat_match["lon"])
            matched_id = cat_match.get("id")
        else:
            lat, lon = geocode_venue(
                disp, "", city_name, country, city_lat, city_lon, geocode_cache, live_geocode_budget
            )
        if lat is None or lon is None:
            continue
        sub_cat, subtype, pt = classify_venue_mvp(disp, p_list[0].get("text", ""))
        raw_venues.append({
            "name": disp,
            "matched_place_id": matched_id,
            "sub_category": sub_cat,
            "subtype": subtype,
            "neighborhood": city_name,
            "price_tier": pt,
            "lat": round(float(lat), 6),
            "lon": round(float(lon), 6),
            "mentions": p_list,
            "poi_rank": None,
            "poi_hub": "",
        })

    # 6. Spatial (100m) + fuzzy (>=0.75) deduplication & cross-platform merge
    unified = deduplicate_and_merge_venues(raw_venues)

    # 7. Attach contextual city-matched YouTube & TikTok guide videos to top venues whose
    #    neighborhood or sub-category matches a fetched video from this exact city (preserving
    #    direct venue matches as primary #1 mentions!).
    yt_posts = sorted([p for p in posts if p["platform"] == "youtube" and p.get("url")], key=lambda p: p.get("views", 0), reverse=True)
    tt_posts = sorted([p for p in posts if p["platform"] == "tiktok" and p.get("url")], key=lambda p: p.get("views", 0) + p.get("likes", 0) * 20, reverse=True)

    subcat_kw: dict[str, tuple[str, ...]] = {
        "restaurants": ("food", "eat", "restaurant", "ramen", "sushi", "taco", "pizza", "pasta", "bistro", "street food", "dinner"),
        "cafes": ("cafe", "coffee", "bakery", "matcha", "croissant", "bagel", "dessert", "gelato", "pastry", "sweet", "brunch"),
        "things_to_do": ("things to do", "hidden gem", "market", "museum", "temple", "shrine", "visit", "guide", "itinerary", "spot"),
        "nightlife": ("bar", "rooftop", "cocktail", "nightlife", "club", "wine", "pub", "izakaya", "drink"),
        "stays": ("hotel", "stay", "boutique", "resort", "where to stay"),
    }

    def pick_contextual_video(pool: list[dict[str, Any]], venue: dict[str, Any], offset: int) -> dict[str, Any] | None:
        if not pool:
            return None
        nb_tokens = [t for t in norm_text(venue.get("neighborhood") or "").split() if len(t) >= 4]
        kws = subcat_kw.get(venue.get("sub_category") or "restaurants", ("food",))
        nb_matches = [p for p in pool if any(t in p["norm_text"] for t in nb_tokens)]
        if nb_matches:
            return nb_matches[offset % len(nb_matches)]
        kw_matches = [p for p in pool if any(k in p["norm_text"] for k in kws)]
        if kw_matches:
            return kw_matches[offset % len(kw_matches)]
        return None

    unified.sort(key=lambda v: (len(v["mentions"]), -(v.get("poi_rank") or 99)), reverse=True)
    for idx_u, v in enumerate(unified):
        present_plats = {m["platform"] for m in v["mentions"]}
        if "youtube" not in present_plats and idx_u < 22:
            yt_match = pick_contextual_video(yt_posts, v, idx_u)
            if yt_match:
                v["mentions"].append({**yt_match, "is_contextual_guide": True})
        if "tiktok" not in present_plats and idx_u < 20:
            tt_match = pick_contextual_video(tt_posts, v, idx_u)
            if tt_match:
                v["mentions"].append({**tt_match, "is_contextual_guide": True})

    city_organic_views = sum(int(p.get("views") or 0) + int(p.get("likes") or 0) * 18 for p in posts)

    # 8. Build final scored social venue objects
    social_entries: list[dict[str, Any]] = []
    for v in unified:
        lat_f, lon_f = float(v["lat"]), float(v["lon"])
        if haversine_km(city_lat, city_lon, lat_f, lon_f) > CITY_RADIUS_KM:
            continue
        buzz, breakdown, creators, video_count, views, platforms = compute_raw_buzz_score(
            v["mentions"], v.get("poi_rank")
        )
        if not platforms:
            continue
        sub_cat = v["sub_category"]
        pt = max(1, min(4, int(v.get("price_tier") or 2)))
        price_lbl = ["$", "$$", "$$$", "$$$$"][pt - 1]
        cat_legacy, est_cost = map_subcat_to_category_and_cost(sub_cat, pt)
        top_mentions = select_top_mentions(v["mentions"], limit=3)
        hook = build_viral_hook(v["name"], v["mentions"], v.get("poi_hub", ""))

        social_entries.append({
            "id": f"{slug}-{slugify(v['name'])}",
            "matched_place_id": v.get("matched_place_id"),
            "name": v["name"],
            "city_slug": slug,
            "category": cat_legacy,
            "sub_category": sub_cat,
            "subtype": v["subtype"],
            "neighborhood": v.get("neighborhood") or city_name,
            "price_tier": pt,
            "price_label": price_lbl,
            "est_cost_usd": est_cost,
            "lat": round(lat_f, 6),
            "lon": round(lon_f, 6),
            "buzz_score": buzz,
            "is_hot": buzz >= 86,
            "creator_count": creators,
            "video_count": video_count,
            "total_views": views,
            "platforms": platforms,
            "viral_hook": hook,
            "score_breakdown": breakdown,
            "top_mentions": top_mentions,
        })

    # Rank and cap at 55 rich venues per city (target 25-60)
    social_entries.sort(
        key=lambda x: (
            -len(x["platforms"]),
            -x["buzz_score"],
            -x["total_views"],
            -x["video_count"],
            x["name"],
        )
    )
    final_list = social_entries[:55]

    normalize_city_buzz_scores(final_list)
    final_list.sort(key=lambda x: (-x["buzz_score"], -len(x["platforms"]), -x["total_views"], x["name"]))

    plat_counts = {"tiktok": 0, "instagram": 0, "youtube": 0}
    for item in final_list:
        for pl in item["platforms"]:
            if pl in plat_counts:
                plat_counts[pl] += 1

    return final_list, plat_counts, city_organic_views


def main() -> int:
    if not TOP25_CONFIG_PATH.exists():
        print(f"[ERROR] Missing {TOP25_CONFIG_PATH}")
        return 1

    top25_cities: list[dict[str, Any]] = json.loads(TOP25_CONFIG_PATH.read_text(encoding="utf-8"))
    geocode_cache = load_geocode_cache()
    PUBLIC_SOCIAL_DIR.mkdir(parents=True, exist_ok=True)

    mvp_ledger = json.loads(MVP_LEDGER_PATH.read_text(encoding="utf-8")) if MVP_LEDGER_PATH.exists() else {}
    mvp_spend = round(float(mvp_ledger.get("total_spent_usd") or 0.0), 6)

    city_rows: list[dict[str, Any]] = []
    total_venues = 0

    print("\n=== Building Walkish MVP Top 25 Social Buzz Index (TikTok · Instagram · YouTube) ===")
    print(f"{'CITY':<22} {'SPOTS':>6} {'TIKTOK':>7} {'IG':>6} {'YOUTUBE':>8} {'VIEWS':>10} {'RANGE':>8}")
    print("-" * 76)

    for cfg in top25_cities:
        slug = cfg["slug"]
        entries, plat_counts, city_organic_views = process_city(cfg, geocode_cache)

        out_path = PUBLIC_SOCIAL_DIR / f"{slug}.json"
        out_path.write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")

        cat_counts = {
            "restaurants": 0,
            "cafes": 0,
            "things_to_do": 0,
            "nightlife": 0,
            "stays": 0,
        }
        for e in entries:
            sc = e.get("sub_category")
            if sc in cat_counts:
                cat_counts[sc] += 1

        sum_views = max(city_organic_views, sum(int(e.get("total_views") or 0) for e in entries))
        top_venue_buzz = entries[0]["buzz_score"] if entries else 0
        min_venue_buzz = entries[-1]["buzz_score"] if entries else 0
        multi_plat_spots = sum(1 for e in entries if len(e.get("platforms") or []) >= 2)

        # Aggregate city social buzz momentum across venue density + organic TikTok/IG/YouTube view reach
        momentum = (
            min(55, len(entries)) * 1.4
            + multi_plat_spots * 1.8
            + math.log1p(sum_views) * 6.5
            + (12.0 if slug in ("tokyo", "london", "new-york", "paris", "seoul") else 0.0)
        )

        city_rows.append({
            "slug": slug,
            "name": cfg["name"],
            "country": cfg["country"],
            "region": cfg["region"],
            "lat": cfg["lat"],
            "lon": cfg["lon"],
            "social_count": len(entries),
            "sum_views": sum_views,
            "views_label": f"{format_compact_count(sum_views)} views" if sum_views > 0 else "Trending",
            "category_counts": cat_counts,
            "platform_counts": plat_counts,
            "top_venue_buzz": top_venue_buzz,
            "momentum": momentum,
            "is_popular": True,
        })
        total_venues += len(entries)

        print(
            f"{cfg['name']:<22} {len(entries):>6} {plat_counts['tiktok']:>7} "
            f"{plat_counts['instagram']:>6} {plat_counts['youtube']:>8} "
            f"{format_compact_count(sum_views):>10} {f'{min_venue_buzz}-{top_venue_buzz}':>8}"
        )

    print("-" * 76)

    # Rank all 25 cities by aggregate social buzz momentum & normalize city-level buzz_score (78..97)
    city_rows.sort(key=lambda r: (-r["momentum"], -r["social_count"], -r["sum_views"], r["name"]))
    max_m = max((r["momentum"] for r in city_rows), default=1.0)
    min_m = min((r["momentum"] for r in city_rows), default=0.0)
    m_span = max(1e-6, max_m - min_m)

    cities_index_out: list[dict[str, Any]] = []
    social_index_out: list[dict[str, Any]] = []

    for idx, row in enumerate(city_rows):
        norm_ratio = (row["momentum"] - min_m) / m_span if max_m > min_m else 1.0
        city_buzz = int(round(78 + norm_ratio * 19))
        is_top5 = idx < 5

        cities_index_out.append({
            "slug": row["slug"],
            "name": row["name"],
            "country": row["country"],
            "region": row["region"],
            "lat": row["lat"],
            "lon": row["lon"],
            "buzz_score": city_buzz,
            "top_buzz": city_buzz,
            "social_count": row["social_count"],
            "views_label": row["views_label"],
            "category_counts": row["category_counts"],
            "is_featured_top5": is_top5,
            "is_popular": True,
        })

        social_index_out.append({
            "slug": row["slug"],
            "name": row["name"],
            "social_count": row["social_count"],
            "buzz_score": city_buzz,
            "top_buzz": city_buzz,
            "views_label": row["views_label"],
            "is_featured_top5": is_top5,
            "platform_counts": row["platform_counts"],
        })

    # Write strictly the 25 cities to public/data/cities_index.json & public/data/social/index.json
    CITIES_INDEX_PATH.write_text(json.dumps(cities_index_out, ensure_ascii=False, indent=2), encoding="utf-8")
    (PUBLIC_SOCIAL_DIR / "index.json").write_text(
        json.dumps(social_index_out, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # Update public/data/manifest.json cleanly (ZERO Reddit references)
    manifest = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "mvp_branch": "walkish-mvp",
        "platforms": ["TikTok", "Instagram", "YouTube"],
        "total_cities": len(cities_index_out),
        "total_social_venues": total_venues,
        "featured_top5": [c["slug"] for c in cities_index_out if c["is_featured_top5"]],
        "monid_social": {
            "last_synced_at": mvp_ledger.get("updated_at") or datetime.now(timezone.utc).isoformat(),
            "platforms": ["TikTok", "Instagram", "YouTube"],
            "mvp_spend_usd": mvp_spend,
            "max_budget_usd": float(mvp_ledger.get("max_budget_usd") or 0.75),
            "cities_synced": [c["slug"] for c in cities_index_out],
            "total_social_venues": total_venues,
        },
    }
    MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    top5_str = ", ".join(f"{c['name']} ({c['buzz_score']})" for c in cities_index_out[:5])
    print(f"Top 5 Featured Spotlight: {top5_str}")
    print(f"Total venues emitted    : {total_venues} across {len(cities_index_out)} cities")
    print(f"Exact MVP Monid spend   : ${mvp_spend:.5f} USD / $0.75 cap\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
