#!/usr/bin/env python3
"""
Walkish — MVP Phase 3: Social Venue Extraction, Deduplication & Buzz Index Builder
Transforms cached Monid.ai TikTok, Instagram, and Reddit raw dumps in data/raw/social/
into static per-city JSON snapshots at public/data/social/<city_slug>.json.

Zero live Monid API calls are made by this script or by the browser.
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
from pathlib import Path
from typing import Any

import requests

ROOT = Path(__file__).resolve().parent.parent
RAW_SOCIAL_DIR = ROOT / "data" / "raw" / "social"
LEDGER_PATH = RAW_SOCIAL_DIR / "spend_ledger.json"
GEOCODE_CACHE_PATH = RAW_SOCIAL_DIR / "geocode_cache.json"

PUBLIC_DATA_DIR = ROOT / "public" / "data"
PUBLIC_CITIES_DIR = PUBLIC_DATA_DIR / "cities"
PUBLIC_SOCIAL_DIR = PUBLIC_DATA_DIR / "social"
CITIES_INDEX_PATH = PUBLIC_DATA_DIR / "cities_index.json"
MANIFEST_PATH = PUBLIC_DATA_DIR / "manifest.json"

NOW_TS = time.time()

# Generic English / location words to never match as standalone venue names
STOP_PLACE_NAMES = {
    "park", "bar", "cafe", "coffee", "tea", "food", "home", "blue", "gold", "best",
    "club", "star", "moon", "sun", "king", "queen", "house", "room", "table", "spot",
    "east", "west", "north", "south", "central", "local", "tokyo", "london", "paris",
    "lisbon", "bangkok", "new york", "manhattan", "brooklyn", "shibuya", "shinjuku",
    "ginza", "soho", "mayfair", "marais", "alfama", "sukhumvit", "siam", "chinatown",
    "borough", "camden", "covent garden", "shoreditch", "montmartre", "chiado",
    "bica", "baixa", "harajuku", "asakusa", "akihabara", "roppongi", "ebisu",
    "hotel", "market", "palace", "garden", "street", "bridge", "tower", "square",
    "museum", "station", "airport", "beach", "river", "china", "japan", "france",
    "thailand", "portugal", "england", "united kingdom", "usa", "thai", "sushi",
    "ramen", "pizza", "pasta", "steak", "tacos", "burger", "bakery", "bistro",
    "noodles", "curry", "brunch", "lunch", "dinner", "breakfast", "dessert", "matcha",
    "vine", "wine", "salt", "pepper", "sugar", "honey", "butter", "cream", "bread",
    "rice", "noodle", "duck", "pork", "beef", "chicken", "fish", "crab", "oyster",
    "origin", "story", "union", "public", "social", "metro", "grand", "royal", "imperial",
    "classic", "modern", "urban", "vintage", "secret", "hidden", "little", "great",
    "solo", "duo", "trio", "zero", "one", "two", "three", "four", "five", "seven",
    "eight", "nine", "ten", "first", "second", "third", "last", "next", "more", "most",
    "pure", "true", "real", "fresh", "sweet", "sour", "spicy", "hot", "cold", "warm",
    "open", "close", "near", "here", "there", "world", "city", "town", "village",
    "alley", "lane", "road", "avenue", "plaza", "court", "hall", "center", "centre",
    "the place", "the spot", "the bar", "the cafe", "the kitchen", "the table",
    "the market", "the garden", "the house", "the club", "the room", "the shop",
    "the store", "the bakery", "the hotel", "the palace", "the tower", "the bridge",
    "the museum", "the park", "the street", "the square", "the station", "the beach",
    "the river", "the church", "the temple", "the shrine", "the castle", "the fort",
    "the space", "bistro s", "blanc", "unique", "courage", "kitchen", "corner",
    "window", "nature", "taste", "style", "simple", "honest", "noble", "humble",
    "lucky", "happy", "quiet", "spring", "summer", "winter", "autumn", "monday",
    "friday", "sunday", "august", "march", "april", "grace", "mercy", "faith",
    "karma", "flora", "focus", "frame", "craft", "spark", "pulse", "sense",
    "plate", "spoon", "knife", "crust", "flour", "water", "flame", "smoke",
    "ember", "pearl", "amber", "ivory", "slate", "stone", "brick", "glass",
    "brass", "steel", "linen", "velvet", "cedar", "olive", "basil", "thyme",
    "ginger", "lemon", "mango", "peach", "berry", "cherry", "apple", "sushi",
    "new york new york", "new york city", "greater london", "central london",
    "city of london", "downtown manhattan", "midtown manhattan",
}

# Known non-Michelin / viral net-new spots per launch city (ONLY included if actually mentioned in fetched Monid posts!)
VIRAL_DISCOVERY_CANDIDATES: dict[str, list[dict[str, Any]]] = {
    "tokyo": [
        {"name": "Udon Shin", "category": "dining", "subtype": "ramen", "neighborhood": "Shinjuku", "price_tier": 1, "aliases": ["udon shin", "udonshin"]},
        {"name": "Tsujihan", "category": "dining", "subtype": "sushi", "neighborhood": "Nihonbashi", "price_tier": 2, "aliases": ["tsujihan"]},
        {"name": "I'm Donut?", "category": "dining", "subtype": "bakery", "neighborhood": "Nakameguro", "price_tier": 1, "aliases": ["im donut", "i'm donut", "imdonut"]},
        {"name": "Koffee Mameya", "category": "dining", "subtype": "cafe", "neighborhood": "Omotesando", "price_tier": 2, "aliases": ["koffee mameya", "mameya"]},
        {"name": "Matcha Stand Maruni", "category": "dining", "subtype": "cafe", "neighborhood": "Tsukiji", "price_tier": 1, "aliases": ["maruni", "matcha stand maruni"]},
        {"name": "Hatcoffee", "category": "dining", "subtype": "cafe", "neighborhood": "Asakusa", "price_tier": 1, "aliases": ["hatcoffee", "hat coffee"]},
        {"name": "Glitch Coffee & Roasters", "category": "dining", "subtype": "cafe", "neighborhood": "Jimbocho", "price_tier": 2, "aliases": ["glitch coffee"]},
        {"name": "Gyukatsu Motomura", "category": "dining", "subtype": "bistro", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["gyukatsu motomura", "motomura"]},
        {"name": "Ichiran", "category": "dining", "subtype": "ramen", "neighborhood": "Shibuya", "price_tier": 1, "aliases": ["ichiran"]},
        {"name": "Afuri Ramen", "category": "dining", "subtype": "ramen", "neighborhood": "Ebisu", "price_tier": 1, "aliases": ["afuri"]},
        {"name": "Age.3 Ginza", "category": "dining", "subtype": "bakery", "neighborhood": "Ginza", "price_tier": 1, "aliases": ["age.3", "age 3"]},
        {"name": "Benitsuru", "category": "dining", "subtype": "cafe", "neighborhood": "Asakusa", "price_tier": 1, "aliases": ["benitsuru"]},
        {"name": "Bongen Coffee", "category": "dining", "subtype": "cafe", "neighborhood": "Ginza", "price_tier": 1, "aliases": ["bongen coffee", "bongen"]},
        {"name": "Hikiniku to Come", "category": "dining", "subtype": "bistro", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["hikiniku to come", "hikiniku"]},
        {"name": "Kikanbo", "category": "dining", "subtype": "ramen", "neighborhood": "Kanda", "price_tier": 1, "aliases": ["kikanbo"]},
        {"name": "Truffle Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Hiroo", "price_tier": 1, "aliases": ["truffle bakery"]},
        {"name": "Shibuya Sky", "category": "sight", "subtype": "viewpoint", "neighborhood": "Shibuya", "price_tier": 2, "aliases": ["shibuya sky"]},
        {"name": "teamLab Borderless", "category": "sight", "subtype": "museum", "neighborhood": "Azabudai Hills", "price_tier": 2, "aliases": ["teamlab borderless", "teamlab planets", "teamlab"]},
        {"name": "Tsukiji Outer Market", "category": "sight", "subtype": "market", "neighborhood": "Tsukiji", "price_tier": 1, "aliases": ["tsukiji outer market", "tsukiji market", "tsukiji"]},
        {"name": "Trunk Hotel", "category": "stay", "subtype": "boutique", "neighborhood": "Shibuya", "price_tier": 3, "aliases": ["trunk hotel"]},
        {"name": "Hotel K5", "category": "stay", "subtype": "boutique", "neighborhood": "Nihonbashi", "price_tier": 3, "aliases": ["hotel k5", "k5 tokyo"]},
        {"name": "Savoy Pizza", "category": "dining", "subtype": "bistro", "neighborhood": "Azabu-Juban", "price_tier": 2, "aliases": ["savoy pizza", "pizza studio tamaki", "pst tokyo"]},
        {"name": "Bar Benfiddich", "category": "dining", "subtype": "bar", "neighborhood": "Shinjuku", "price_tier": 3, "aliases": ["benfiddich", "bar benfiddich"]},
        {"name": "The SG Club", "category": "dining", "subtype": "bar", "neighborhood": "Shibuya", "price_tier": 3, "aliases": ["sg club", "the sg club"]},
    ],
    "london": [
        {"name": "Dishoom", "category": "dining", "subtype": "bistro", "neighborhood": "Shoreditch", "price_tier": 2, "aliases": ["dishoom"]},
        {"name": "Padella", "category": "dining", "subtype": "bistro", "neighborhood": "Borough Market", "price_tier": 2, "aliases": ["padella"]},
        {"name": "Buns From Home", "category": "dining", "subtype": "bakery", "neighborhood": "Notting Hill", "price_tier": 1, "aliases": ["buns from home"]},
        {"name": "Arôme Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Covent Garden", "price_tier": 1, "aliases": ["arome bakery", "arome"]},
        {"name": "Jolene Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Newington Green", "price_tier": 2, "aliases": ["jolene"]},
        {"name": "Toad Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Camberwell", "price_tier": 1, "aliases": ["toad bakery"]},
        {"name": "Pophams Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Islington", "price_tier": 1, "aliases": ["pophams"]},
        {"name": "Layla Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Portobello", "price_tier": 1, "aliases": ["layla bakery"]},
        {"name": "Fortitude Bakehouse", "category": "dining", "subtype": "bakery", "neighborhood": "Bloomsbury", "price_tier": 1, "aliases": ["fortitude bakehouse", "fortitude"]},
        {"name": "Bageriet", "category": "dining", "subtype": "bakery", "neighborhood": "Covent Garden", "price_tier": 1, "aliases": ["bageriet"]},
        {"name": "Beigel Bake", "category": "dining", "subtype": "street_food", "neighborhood": "Brick Lane", "price_tier": 1, "aliases": ["beigel bake", "brick lane bagel"]},
        {"name": "Borough Market", "category": "sight", "subtype": "market", "neighborhood": "Southwark", "price_tier": 1, "aliases": ["borough market"]},
        {"name": "Blacklock", "category": "dining", "subtype": "bistro", "neighborhood": "Soho", "price_tier": 2, "aliases": ["blacklock"]},
        {"name": "Kiln", "category": "dining", "subtype": "bistro", "neighborhood": "Soho", "price_tier": 2, "aliases": ["kiln soho", "kiln london"]},
        {"name": "Speedboat Bar", "category": "dining", "subtype": "bistro", "neighborhood": "Soho", "price_tier": 2, "aliases": ["speedboat bar"]},
        {"name": "Roti King", "category": "dining", "subtype": "street_food", "neighborhood": "Euston", "price_tier": 1, "aliases": ["roti king"]},
        {"name": "Manteca", "category": "dining", "subtype": "bistro", "neighborhood": "Shoreditch", "price_tier": 3, "aliases": ["manteca"]},
        {"name": "Brat", "category": "dining", "subtype": "fine_dining", "neighborhood": "Shoreditch", "price_tier": 3, "aliases": ["brat shoreditch", "brat london"]},
        {"name": "Mountain", "category": "dining", "subtype": "fine_dining", "neighborhood": "Soho", "price_tier": 3, "aliases": ["mountain soho", "mountain london"]},
        {"name": "Bouchon Racine", "category": "dining", "subtype": "bistro", "neighborhood": "Farringdon", "price_tier": 3, "aliases": ["bouchon racine"]},
        {"name": "The Devonshire", "category": "dining", "subtype": "bar", "neighborhood": "Soho", "price_tier": 2, "aliases": ["the devonshire", "devonshire soho"]},
        {"name": "WatchHouse Coffee", "category": "dining", "subtype": "cafe", "neighborhood": "Bermondsey", "price_tier": 1, "aliases": ["watchhouse"]},
        {"name": "Rosslyn Coffee", "category": "dining", "subtype": "cafe", "neighborhood": "City of London", "price_tier": 1, "aliases": ["rosslyn coffee", "rosslyn"]},
        {"name": "Monmouth Coffee", "category": "dining", "subtype": "cafe", "neighborhood": "Borough", "price_tier": 1, "aliases": ["monmouth coffee", "monmouth"]},
        {"name": "The Hoxton Shoreditch", "category": "stay", "subtype": "boutique", "neighborhood": "Shoreditch", "price_tier": 3, "aliases": ["the hoxton", "hoxton shoreditch"]},
        {"name": "Broadwick Soho", "category": "stay", "subtype": "boutique", "neighborhood": "Soho", "price_tier": 4, "aliases": ["broadwick soho"]},
        {"name": "Humble Crumble", "category": "dining", "subtype": "dessert", "neighborhood": "Borough Market", "price_tier": 1, "aliases": ["humble crumble"]},
        {"name": "Chestnut Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Belgravia", "price_tier": 1, "aliases": ["chestnut bakery"]},
    ],
    "new-york": [
        {"name": "L'Industrie Pizzeria", "category": "dining", "subtype": "street_food", "neighborhood": "Williamsburg", "price_tier": 1, "aliases": ["l'industrie", "lindustrie", "l industrie"]},
        {"name": "Radio Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Greenpoint", "price_tier": 1, "aliases": ["radio bakery"]},
        {"name": "Apollo Bagels", "category": "dining", "subtype": "bakery", "neighborhood": "East Village", "price_tier": 1, "aliases": ["apollo bagels"]},
        {"name": "Levain Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "Upper West Side", "price_tier": 1, "aliases": ["levain bakery", "levain"]},
        {"name": "Dominique Ansel Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "SoHo", "price_tier": 2, "aliases": ["dominique ansel"]},
        {"name": "Lafayette Grand Café", "category": "dining", "subtype": "bakery", "neighborhood": "NoHo", "price_tier": 2, "aliases": ["lafayette bakery", "lafayette"]},
        {"name": "Supermoon Bakehouse", "category": "dining", "subtype": "bakery", "neighborhood": "Lower East Side", "price_tier": 1, "aliases": ["supermoon bakehouse", "supermoon"]},
        {"name": "Librae Bakery", "category": "dining", "subtype": "bakery", "neighborhood": "East Village", "price_tier": 1, "aliases": ["librae bakery", "librae"]},
        {"name": "La Cabra", "category": "dining", "subtype": "cafe", "neighborhood": "East Village", "price_tier": 1, "aliases": ["la cabra"]},
        {"name": "Katz's Delicatessen", "category": "dining", "subtype": "street_food", "neighborhood": "Lower East Side", "price_tier": 2, "aliases": ["katz's", "katzs", "katz deli"]},
        {"name": "Los Tacos No. 1", "category": "dining", "subtype": "street_food", "neighborhood": "Chelsea Market", "price_tier": 1, "aliases": ["los tacos no 1", "los tacos no. 1", "los tacos"]},
        {"name": "Via Carota", "category": "dining", "subtype": "bistro", "neighborhood": "West Village", "price_tier": 3, "aliases": ["via carota"]},
        {"name": "Carbone", "category": "dining", "subtype": "fine_dining", "neighborhood": "Greenwich Village", "price_tier": 4, "aliases": ["carbone"]},
        {"name": "Tatiana by Kwame Onwuachi", "category": "dining", "subtype": "fine_dining", "neighborhood": "Lincoln Center", "price_tier": 4, "aliases": ["tatiana"]},
        {"name": "Semma", "category": "dining", "subtype": "fine_dining", "neighborhood": "West Village", "price_tier": 3, "aliases": ["semma"]},
        {"name": "Torrisi", "category": "dining", "subtype": "fine_dining", "neighborhood": "Nolita", "price_tier": 4, "aliases": ["torrisi"]},
        {"name": "4 Charles Prime Rib", "category": "dining", "subtype": "fine_dining", "neighborhood": "West Village", "price_tier": 4, "aliases": ["4 charles", "four charles"]},
        {"name": "Don Angie", "category": "dining", "subtype": "bistro", "neighborhood": "West Village", "price_tier": 3, "aliases": ["don angie"]},
        {"name": "Balthazar", "category": "dining", "subtype": "bistro", "neighborhood": "SoHo", "price_tier": 3, "aliases": ["balthazar"]},
        {"name": "Lucali", "category": "dining", "subtype": "bistro", "neighborhood": "Carroll Gardens", "price_tier": 2, "aliases": ["lucali"]},
        {"name": "Joe's Pizza", "category": "dining", "subtype": "street_food", "neighborhood": "Greenwich Village", "price_tier": 1, "aliases": ["joe's pizza", "joes pizza"]},
        {"name": "Scarr's Pizza", "category": "dining", "subtype": "street_food", "neighborhood": "Lower East Side", "price_tier": 1, "aliases": ["scarr's", "scarrs"]},
        {"name": "L'Artusi", "category": "dining", "subtype": "bistro", "neighborhood": "West Village", "price_tier": 3, "aliases": ["l'artusi", "lartusi"]},
        {"name": "Cote Korean Steakhouse", "category": "dining", "subtype": "fine_dining", "neighborhood": "Flatiron", "price_tier": 4, "aliases": ["cote nyc", "cote korean"]},
        {"name": "Dhamaka", "category": "dining", "subtype": "bistro", "neighborhood": "Lower East Side", "price_tier": 3, "aliases": ["dhamaka"]},
        {"name": "Double Chicken Please", "category": "dining", "subtype": "bar", "neighborhood": "Lower East Side", "price_tier": 2, "aliases": ["double chicken please"]},
        {"name": "Nine Orchard", "category": "stay", "subtype": "boutique", "neighborhood": "Lower East Side", "price_tier": 4, "aliases": ["nine orchard"]},
        {"name": "The Ludlow Hotel", "category": "stay", "subtype": "boutique", "neighborhood": "Lower East Side", "price_tier": 3, "aliases": ["ludlow hotel", "the ludlow"]},
    ],
    "paris": [
        {"name": "Mamiche", "category": "dining", "subtype": "bakery", "neighborhood": "9th Arr.", "price_tier": 1, "aliases": ["mamiche"]},
        {"name": "Du Pain et des Idées", "category": "dining", "subtype": "bakery", "neighborhood": "Canal Saint-Martin", "price_tier": 1, "aliases": ["du pain et des idees"]},
        {"name": "The French Bastards", "category": "dining", "subtype": "bakery", "neighborhood": "Oberkampf", "price_tier": 1, "aliases": ["french bastards"]},
        {"name": "Cédric Grolet Opéra", "category": "dining", "subtype": "bakery", "neighborhood": "Opéra", "price_tier": 2, "aliases": ["cedric grolet"]},
        {"name": "Boulangerie Utopie", "category": "dining", "subtype": "bakery", "neighborhood": "11th Arr.", "price_tier": 1, "aliases": ["boulangerie utopie", "utopie"]},
        {"name": "Poilâne", "category": "dining", "subtype": "bakery", "neighborhood": "Saint-Germain", "price_tier": 1, "aliases": ["poilane"]},
        {"name": "Bo&Mie", "category": "dining", "subtype": "bakery", "neighborhood": "Louvre", "price_tier": 1, "aliases": ["bo&mie", "bo and mie", "bomie"]},
        {"name": "Pink Mamma", "category": "dining", "subtype": "bistro", "neighborhood": "Pigalle", "price_tier": 2, "aliases": ["pink mamma"]},
        {"name": "Bouillon Chartier", "category": "dining", "subtype": "bistro", "neighborhood": "Grands Boulevards", "price_tier": 1, "aliases": ["bouillon chartier", "chartier"]},
        {"name": "Bouillon Pigalle", "category": "dining", "subtype": "bistro", "neighborhood": "Pigalle", "price_tier": 1, "aliases": ["bouillon pigalle"]},
        {"name": "Le Relais de l'Entrecôte", "category": "dining", "subtype": "bistro", "neighborhood": "Saint-Germain", "price_tier": 2, "aliases": ["relais de l'entrecote", "l'entrecote", "entrecote"]},
        {"name": "L'As du Fallafel", "category": "dining", "subtype": "street_food", "neighborhood": "Le Marais", "price_tier": 1, "aliases": ["l'as du fallafel", "las du fallafel", "as du fallafel"]},
        {"name": "Bistrot Paul Bert", "category": "dining", "subtype": "bistro", "neighborhood": "11th Arr.", "price_tier": 3, "aliases": ["paul bert", "bistrot paul bert"]},
        {"name": "Septime", "category": "dining", "subtype": "fine_dining", "neighborhood": "11th Arr.", "price_tier": 4, "aliases": ["septime"]},
        {"name": "Clamato", "category": "dining", "subtype": "sushi", "neighborhood": "11th Arr.", "price_tier": 3, "aliases": ["clamato"]},
        {"name": "Café de Flore", "category": "dining", "subtype": "cafe", "neighborhood": "Saint-Germain", "price_tier": 2, "aliases": ["cafe de flore"]},
        {"name": "Angelina Paris", "category": "dining", "subtype": "cafe", "neighborhood": "Tuileries", "price_tier": 2, "aliases": ["angelina"]},
        {"name": "Carette", "category": "dining", "subtype": "cafe", "neighborhood": "Place des Vosges", "price_tier": 2, "aliases": ["carette"]},
        {"name": "Dreamin Man", "category": "dining", "subtype": "cafe", "neighborhood": "11th Arr.", "price_tier": 1, "aliases": ["dreamin man"]},
        {"name": "Substance", "category": "dining", "subtype": "fine_dining", "neighborhood": "16th Arr.", "price_tier": 4, "aliases": ["substance paris"]},
        {"name": "Chez Janou", "category": "dining", "subtype": "bistro", "neighborhood": "Le Marais", "price_tier": 2, "aliases": ["chez janou"]},
        {"name": "Parcelles", "category": "dining", "subtype": "bistro", "neighborhood": "Le Marais", "price_tier": 3, "aliases": ["parcelles"]},
        {"name": "Miznon", "category": "dining", "subtype": "street_food", "neighborhood": "Le Marais", "price_tier": 1, "aliases": ["miznon"]},
        {"name": "Hôtel Grand Amour", "category": "stay", "subtype": "boutique", "neighborhood": "10th Arr.", "price_tier": 3, "aliases": ["grand amour", "hotel amour"]},
    ],
    "lisbon": [
        {"name": "Pastéis de Belém", "category": "dining", "subtype": "bakery", "neighborhood": "Belém", "price_tier": 1, "aliases": ["pasteis de belem", "belem"]},
        {"name": "Manteigaria", "category": "dining", "subtype": "bakery", "neighborhood": "Chiado", "price_tier": 1, "aliases": ["manteigaria"]},
        {"name": "Fábrica da Nata", "category": "dining", "subtype": "bakery", "neighborhood": "Baixa", "price_tier": 1, "aliases": ["fabrica da nata"]},
        {"name": "Castro Atelier", "category": "dining", "subtype": "bakery", "neighborhood": "Chiado", "price_tier": 1, "aliases": ["castro pastel", "castro"]},
        {"name": "Cervejaria Ramiro", "category": "dining", "subtype": "sushi", "neighborhood": "Intendente", "price_tier": 3, "aliases": ["ramiro", "cervejaria ramiro"]},
        {"name": "Time Out Market Lisboa", "category": "sight", "subtype": "market", "neighborhood": "Cais do Sodré", "price_tier": 2, "aliases": ["time out market", "timeout market"]},
        {"name": "Taberna da Rua das Flores", "category": "dining", "subtype": "bistro", "neighborhood": "Chiado", "price_tier": 2, "aliases": ["taberna da rua das flores", "rua das flores"]},
        {"name": "A Cevicheria", "category": "dining", "subtype": "sushi", "neighborhood": "Príncipe Real", "price_tier": 2, "aliases": ["a cevicheria", "cevicheria"]},
        {"name": "Prado", "category": "dining", "subtype": "fine_dining", "neighborhood": "Baixa", "price_tier": 3, "aliases": ["prado lisbon", "prado restaurante", "prado"]},
        {"name": "O Velho Eurico", "category": "dining", "subtype": "bistro", "neighborhood": "Mouraria", "price_tier": 2, "aliases": ["velho eurico", "o velho eurico"]},
        {"name": "Zé da Mouraria", "category": "dining", "subtype": "bistro", "neighborhood": "Mouraria", "price_tier": 2, "aliases": ["ze da mouraria"]},
        {"name": "Bifanas do Afonso", "category": "dining", "subtype": "street_food", "neighborhood": "Baixa", "price_tier": 1, "aliases": ["bifanas do afonso", "afonso"]},
        {"name": "Copenhagen Coffee Lab", "category": "dining", "subtype": "cafe", "neighborhood": "Príncipe Real", "price_tier": 1, "aliases": ["copenhagen coffee lab"]},
        {"name": "Fábrica Coffee Roasters", "category": "dining", "subtype": "cafe", "neighborhood": "Príncipe Real", "price_tier": 1, "aliases": ["fabrica coffee"]},
        {"name": "Comoba", "category": "dining", "subtype": "cafe", "neighborhood": "Cais do Sodré", "price_tier": 2, "aliases": ["comoba"]},
        {"name": "LX Factory", "category": "sight", "subtype": "market", "neighborhood": "Alcântara", "price_tier": 1, "aliases": ["lx factory", "lxfactory"]},
        {"name": "Ponto Final", "category": "dining", "subtype": "bistro", "neighborhood": "Almada", "price_tier": 2, "aliases": ["ponto final"]},
        {"name": "AlmaLusa Baixa", "category": "stay", "subtype": "boutique", "neighborhood": "Baixa", "price_tier": 3, "aliases": ["almalusa"]},
        {"name": "Torel Palace Lisbon", "category": "stay", "subtype": "boutique", "neighborhood": "Torel", "price_tier": 4, "aliases": ["torel palace"]},
        {"name": "Solar dos Presuntos", "category": "dining", "subtype": "bistro", "neighborhood": "Avenida", "price_tier": 3, "aliases": ["solar dos presuntos"]},
        {"name": "Tapisco", "category": "dining", "subtype": "bistro", "neighborhood": "Príncipe Real", "price_tier": 2, "aliases": ["tapisco"]},
        {"name": "Bairro do Avillez", "category": "dining", "subtype": "bistro", "neighborhood": "Chiado", "price_tier": 3, "aliases": ["bairro do avillez", "avillez"]},
    ],
    "bangkok": [
        {"name": "Jeh O Chula", "category": "dining", "subtype": "ramen", "neighborhood": "Banthat Thong", "price_tier": 1, "aliases": ["jeh o chula", "jeh o"]},
        {"name": "Jay Fai", "category": "dining", "subtype": "street_food", "neighborhood": "Old Town", "price_tier": 3, "aliases": ["jay fai", "raan jay fai"]},
        {"name": "Thipsamai", "category": "dining", "subtype": "street_food", "neighborhood": "Old Town", "price_tier": 1, "aliases": ["thipsamai", "thip samai"]},
        {"name": "After You Dessert Cafe", "category": "dining", "subtype": "dessert", "neighborhood": "Siam", "price_tier": 1, "aliases": ["after you"]},
        {"name": "Wattana Panich", "category": "dining", "subtype": "ramen", "neighborhood": "Ekkamai", "price_tier": 1, "aliases": ["wattana panich"]},
        {"name": "Here Hai", "category": "dining", "subtype": "street_food", "neighborhood": "Ekkamai", "price_tier": 2, "aliases": ["here hai"]},
        {"name": "Pe Aor Tom Yum", "category": "dining", "subtype": "ramen", "neighborhood": "Ratchathewi", "price_tier": 1, "aliases": ["pe aor"]},
        {"name": "Kub Kao Kub Pla", "category": "dining", "subtype": "bistro", "neighborhood": "Thonglor", "price_tier": 2, "aliases": ["kub kao kub pla"]},
        {"name": "Factory Coffee", "category": "dining", "subtype": "cafe", "neighborhood": "Phaya Thai", "price_tier": 1, "aliases": ["factory coffee"]},
        {"name": "Mother Roaster", "category": "dining", "subtype": "cafe", "neighborhood": "Talat Noi", "price_tier": 1, "aliases": ["mother roaster"]},
        {"name": "Hong Sieng Kong", "category": "dining", "subtype": "cafe", "neighborhood": "Talat Noi", "price_tier": 2, "aliases": ["hong sieng kong"]},
        {"name": "Nueng Nom Nua", "category": "dining", "subtype": "dessert", "neighborhood": "Banthat Thong", "price_tier": 1, "aliases": ["nueng nom nua"]},
        {"name": "Tichuca Rooftop Bar", "category": "dining", "subtype": "bar", "neighborhood": "Thonglor", "price_tier": 3, "aliases": ["tichuca"]},
        {"name": "BKK Social Club", "category": "dining", "subtype": "bar", "neighborhood": "Riverside", "price_tier": 3, "aliases": ["bkk social club"]},
        {"name": "Jodd Fairs", "category": "sight", "subtype": "market", "neighborhood": "Rama 9", "price_tier": 1, "aliases": ["jodd fairs"]},
        {"name": "Banthat Thong Night Market", "category": "sight", "subtype": "market", "neighborhood": "Banthat Thong", "price_tier": 1, "lat": 13.7438, "lon": 100.5227, "aliases": ["banthat thong", "bantadthong"]},
        {"name": "Chinatown Yaowarat", "category": "sight", "subtype": "market", "neighborhood": "Yaowarat", "price_tier": 1, "aliases": ["yaowarat"]},
        {"name": "Chatuchak Weekend Market", "category": "sight", "subtype": "market", "neighborhood": "Chatuchak", "price_tier": 1, "aliases": ["chatuchak"]},
        {"name": "ICONSIAM", "category": "sight", "subtype": "market", "neighborhood": "Riverside", "price_tier": 2, "aliases": ["iconsiam"]},
        {"name": "Phed Mark", "category": "dining", "subtype": "street_food", "neighborhood": "Ekkamai", "price_tier": 1, "aliases": ["phed mark"]},
        {"name": "Polo Fried Chicken", "category": "dining", "subtype": "street_food", "neighborhood": "Lumphini", "price_tier": 1, "aliases": ["polo fried chicken", "soi polo"]},
        {"name": "Mae Varee Mango Sticky Rice", "category": "dining", "subtype": "dessert", "neighborhood": "Thonglor", "price_tier": 1, "aliases": ["mae varee"]},
        {"name": "The Standard Bangkok", "category": "stay", "subtype": "boutique", "neighborhood": "Sathorn", "price_tier": 3, "aliases": ["the standard bangkok", "standard bangkok"]},
        {"name": "Capella Bangkok", "category": "stay", "subtype": "luxury", "neighborhood": "Riverside", "price_tier": 4, "aliases": ["capella bangkok"]},
        {"name": "Karun Thai Tea", "category": "dining", "subtype": "cafe", "neighborhood": "Siam", "price_tier": 1, "aliases": ["karun thai tea", "karun"]},
    ],
}

REDDIT_NEG_RX = re.compile(
    r"\b(overrated|tourist trap|not worth|skip it|skip this|overhyped|mediocre|disappointing|"
    r"2 hour wait|two hour wait|long queue|long line|too touristy|waste of time|avoid)\b",
    re.IGNORECASE,
)
REDDIT_POS_RX = re.compile(
    r"\b(worth it|amazing|best|must try|must visit|love|loved|favorite|favourite|incredible|"
    r"delicious|recommend|highly recommend|solid|fantastic|phenomenal|unreal|10/10|hidden gem)\b",
    re.IGNORECASE,
)


def norm_text(s: str) -> str:
    s = unicodedata.normalize("NFKD", str(s or "")).encode("ascii", "ignore").decode("ascii")
    s = re.sub(r"[^a-z0-9]+", " ", s.lower()).strip()
    return s


def slugify(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", norm_text(s)).strip("-") or "spot"


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(min(1.0, a)))


def parse_timestamp(val: Any) -> float:
    if isinstance(val, (int, float)):
        ts = float(val)
        if ts > 1e12:
            ts /= 1000.0
        return ts if ts > 1e8 else NOW_TS - 30 * 86400
    if isinstance(val, str) and val.strip():
        try:
            dt = datetime.fromisoformat(val.strip().replace("Z", "+00:00"))
            return dt.timestamp()
        except Exception:
            pass
    return NOW_TS - 30 * 86400


def format_age(ts: float) -> tuple[float, str]:
    days = max(0.2, (NOW_TS - ts) / 86400.0)
    if days < 1:
        return days, f"{max(1, int(days * 24))}h ago"
    if days < 14:
        return days, f"{int(round(days))}d ago"
    if days < 60:
        return days, f"{max(2, int(round(days / 7)))}w ago"
    return days, f"{max(2, int(round(days / 30)))}mo ago"


def format_compact_count(n: int) -> str:
    if n >= 1_000_000:
        return f"{n / 1_000_000:.1f}".rstrip("0").rstrip(".") + "M"
    if n >= 1_000:
        return f"{n / 1_000:.1f}".rstrip("0").rstrip(".") + "K"
    return str(n)


def clean_excerpt(text: str, max_len: int = 140) -> str:
    t = re.sub(r"https?://\S+", "", str(text or ""))
    t = re.sub(r"#[A-Za-z0-9_]+", "", t)
    t = re.sub(r"\s+", " ", t).strip()
    if len(t) > max_len:
        t = t[: max_len - 1].rstrip(" ,;:-") + "…"
    return t


def extract_items_list(output: Any) -> list[dict[str, Any]]:
    if isinstance(output, list):
        return [x for x in output if isinstance(x, dict)]
    if isinstance(output, dict):
        for k in ("data", "posts", "items", "videos", "results"):
            v = output.get(k)
            if isinstance(v, list):
                return [x for x in v if isinstance(x, dict)]
            if isinstance(v, dict):
                for sk in ("posts", "items", "videos", "data", "children"):
                    sv = v.get(sk)
                    if isinstance(sv, list):
                        return [x for x in sv if isinstance(x, dict)]
    return []


def normalize_raw_post(raw: dict[str, Any], platform: str, provider: str) -> dict[str, Any] | None:
    if platform == "tiktok":
        author = raw.get("author") or {}
        if isinstance(author, dict):
            handle = author.get("username") or author.get("uniqueId") or author.get("handle") or author.get("nickname") or "creator"
        else:
            handle = str(author or "creator")
        handle = "@" + handle.lstrip("@")
        stats = raw.get("stats") or raw.get("statistics") or {}
        views = int(stats.get("play_count") or stats.get("playCount") or raw.get("views") or 0)
        likes = int(stats.get("digg_count") or stats.get("like_count") or stats.get("likes") or raw.get("likes") or 0)
        comments = int(stats.get("comment_count") or stats.get("comments") or raw.get("comments") or 0)
        desc = str(raw.get("desc") or raw.get("text") or raw.get("caption") or "").strip()
        tags = raw.get("hashtags") or []
        tag_str = " ".join(
            (t.get("name") or t.get("title") or "") if isinstance(t, dict) else str(t)
            for t in tags
        )
        url = str(raw.get("url") or "").strip()
        if not url and raw.get("id"):
            url = f"https://www.tiktok.com/{handle}/video/{raw['id']}"
        ts = parse_timestamp(raw.get("create_time") or raw.get("postedAt") or raw.get("createTime"))
        age_days, age_lbl = format_age(ts)
        metric = f"{format_compact_count(views)} views" if views > 0 else f"{format_compact_count(likes)} likes"
        return {
            "platform": "tiktok",
            "post_id": str(raw.get("id") or url),
            "handle": handle,
            "url": url,
            "title": "",
            "text": f"{desc} {tag_str}".strip(),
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
        owner = raw.get("owner") or {}
        handle = (owner.get("username") if isinstance(owner, dict) else str(owner or "")) or "creator"
        handle = "@" + handle.lstrip("@")
        caption = str(raw.get("caption") or "").strip()
        if isinstance(raw.get("caption"), dict):
            caption = str(raw["caption"].get("text") or "").strip()
        loc = raw.get("location") or {}
        loc_name = str(loc.get("name") or "").strip() if isinstance(loc, dict) else ""
        loc_lat = loc.get("lat") if isinstance(loc, dict) else None
        loc_lon = (loc.get("lng") or loc.get("lon")) if isinstance(loc, dict) else None
        views = int(raw.get("play_count") or raw.get("video_view_count") or 0)
        likes = int(raw.get("like_count") or raw.get("likes") or 0)
        comments = int(raw.get("comment_count") or 0)
        url = str(raw.get("url") or "").strip()
        if not url and raw.get("shortcode"):
            url = f"https://www.instagram.com/p/{raw['shortcode']}/"
        ts = parse_timestamp(raw.get("taken_at") or raw.get("timestamp"))
        age_days, age_lbl = format_age(ts)
        metric = (
            f"{format_compact_count(views)} views"
            if views > 0
            else f"{format_compact_count(likes)} likes" if likes > 0 else f"{comments} comments"
        )
        return {
            "platform": "instagram",
            "post_id": str(raw.get("id") or raw.get("shortcode") or url),
            "handle": handle,
            "url": url,
            "title": "",
            "text": f"{caption} {loc_name}".strip(),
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

    if platform == "reddit":
        sub = str(raw.get("subreddit") or "travel").lstrip("r/")
        handle = f"r/{sub}"
        title = str(raw.get("title") or "").strip()
        body = str(raw.get("selftext") or raw.get("text") or "").strip()
        score = int(raw.get("score") or raw.get("likes") or 0)
        comments = int(raw.get("numComments") or raw.get("comments") or 0)
        url = str(raw.get("url") or "").strip()
        permalink = str(raw.get("permalink") or "").strip()
        if permalink.startswith("/r/"):
            url = f"https://www.reddit.com{permalink}"
        elif not url.startswith("http"):
            url = f"https://www.reddit.com/r/{sub}/"
        ts = parse_timestamp(raw.get("createdUtc") or raw.get("postedAt"))
        age_days, age_lbl = format_age(ts)
        metric = f"{format_compact_count(score)} upvotes" if score > 0 else f"{comments} comments"
        return {
            "platform": "reddit",
            "post_id": str(raw.get("id") or url),
            "handle": handle,
            "url": url,
            "title": title,
            "text": f"{title}\n{body}".strip(),
            "excerpt": clean_excerpt(title or body, 130),
            "location_name": "",
            "location_lat": None,
            "location_lon": None,
            "views": 0,
            "likes": score,
            "comments": comments,
            "ts": ts,
            "age_days": age_days,
            "age_label": age_lbl,
            "metric_label": metric,
        }

    return None


def load_geocode_cache() -> dict[str, Any]:
    if GEOCODE_CACHE_PATH.exists():
        try:
            return json.loads(GEOCODE_CACHE_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {}


def save_geocode_cache(cache: dict[str, Any]) -> None:
    RAW_SOCIAL_DIR.mkdir(parents=True, exist_ok=True)
    GEOCODE_CACHE_PATH.write_text(json.dumps(cache, indent=2, ensure_ascii=False), encoding="utf-8")


def geocode_venue(
    name: str,
    neighborhood: str,
    city_name: str,
    country: str,
    city_lat: float,
    city_lon: float,
    cache: dict[str, Any],
) -> tuple[float | None, float | None]:
    cache_key = f"{slugify(city_name)}::{slugify(name)}"
    if cache_key in cache:
        rec = cache[cache_key]
        return (rec.get("lat"), rec.get("lon")) if rec else (None, None)

    queries = []
    if neighborhood:
        queries.append(f"{name}, {neighborhood}, {city_name}, {country}")
    queries.append(f"{name}, {city_name}, {country}")

    headers = {"User-Agent": "WalkishETL/1.0 (social-buzz-geocoder)", "Accept": "application/json"}
    for q in queries:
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
                if haversine_km(city_lat, city_lon, la, lo) <= 32.0:
                    cache[cache_key] = {"lat": round(la, 6), "lon": round(lo, 6), "query": q}
                    save_geocode_cache(cache)
                    return round(la, 6), round(lo, 6)
        except Exception:
            continue

    cache[cache_key] = None
    save_geocode_cache(cache)
    return None, None


def infer_catalog_subtype(place: dict[str, Any]) -> str:
    cat = place.get("category")
    txt = f"{place.get('cuisine_or_type', '')} {place.get('name', '')} {place.get('summary', '')}".lower()
    if cat == "hotel":
        seg = place.get("stay_segment") or ""
        if seg == "flagship_luxury" or place.get("guide_tier") in ("3_keys", "2_keys", "1_key", "luxury_guide"):
            return "luxury"
        if seg == "budget_gem":
            return "budget"
        return "boutique"
    if cat == "attraction":
        if any(k in txt for k in ("museum", "gallery", "art")):
            return "museum"
        if any(k in txt for k in ("market", "bazaar", "shopping")):
            return "market"
        if any(k in txt for k in ("park", "garden")):
            return "park"
        if any(k in txt for k in ("tower", "sky", "view", "observatory")):
            return "viewpoint"
        return "landmark"
    if any(k in txt for k in ("sushi", "omakase", "seafood")):
        return "sushi"
    if any(k in txt for k in ("ramen", "noodle", "udon", "soba", "pho")):
        return "ramen"
    if any(k in txt for k in ("bakery", "pastry", "patisserie", "donut", "croissant")):
        return "bakery"
    if any(k in txt for k in ("cafe", "coffee", "tea", "matcha", "dessert", "gelato")):
        return "cafe"
    if any(k in txt for k in ("bar", "cocktail", "wine", "rooftop", "izakaya")):
        return "bar"
    if any(k in txt for k in ("street food", "small eats", "taco", "pizza", "deli")):
        return "street_food"
    if place.get("guide_tier") in ("3_stars", "2_stars", "1_star"):
        return "fine_dining"
    return "bistro"


def map_catalog_category(cat: str) -> str:
    if cat == "hotel":
        return "stay"
    if cat == "attraction":
        return "sight"
    return "dining"


def extract_neighborhood_from_place(place: dict[str, Any], city_name: str) -> str:
    addr = str(place.get("address") or "").strip()
    if "," in addr:
        parts = [p.strip() for p in addr.split(",") if p.strip()]
        for part in parts[1:]:
            if len(part) <= 26 and not re.match(r"^\d+$", part) and part.lower() != city_name.lower() and part.lower() != str(place.get("country") or "").lower():
                return part
    return city_name


def build_viral_hook(name: str, mentions: list[dict[str, Any]], sentiment: str, guide_match: str | None) -> str:
    platforms = sorted({m["platform"] for m in mentions})
    plat_lbl = " & ".join(
        {"tiktok": "TikTok", "instagram": "Instagram", "reddit": "Reddit"}[p] for p in platforms
    )
    # Pick cleanest descriptive caption excerpt
    best_exc = ""
    for m in mentions:
        exc = m.get("excerpt") or ""
        if len(exc) >= 28:
            best_exc = exc
            break
    if best_exc:
        snippet = best_exc.rstrip(".!?")
        if len(snippet) > 105:
            snippet = snippet[:102].rstrip(" ,;:-") + "…"
        if sentiment == "Mixed Reddit Hype":
            return f"Buzzing on {plat_lbl} with mixed Reddit wait-time notes — \"{snippet}\""
        if guide_match:
            return f"{guide_match} spot trending on {plat_lbl}: \"{snippet}\""
        return f"Trending on {plat_lbl} — \"{snippet}\""

    if sentiment == "Reddit Verified":
        return f"Frequently recommended across {plat_lbl} travel threads for standout quality."
    if sentiment == "Mixed Reddit Hype":
        return f"Viral on {plat_lbl}, though Reddit travelers flag queues and mixed value."
    return f"Gaining momentum across {plat_lbl} travel & food creators right now."


def score_venue_mentions(
    mentions: list[dict[str, Any]],
) -> tuple[int, dict[str, int], str, int, int, list[str]]:
    unique_creators = len({f"{m['platform']}:{m['handle']}" for m in mentions})
    total_views = sum(int(m.get("views") or 0) for m in mentions)
    total_likes = sum(int(m.get("likes") or 0) for m in mentions)
    total_comments = sum(int(m.get("comments") or 0) for m in mentions)
    effective_reach = total_views + total_likes * 22 + total_comments * 75

    platforms = sorted({m["platform"] for m in mentions})
    has_tt = "tiktok" in platforms
    has_ig = "instagram" in platforms
    has_rd = "reddit" in platforms

    # Reddit sentiment reality-check
    rd_posts = [m for m in mentions if m["platform"] == "reddit"]
    neg_hits = sum(1 for m in rd_posts if REDDIT_NEG_RX.search(m["text"]))
    pos_hits = sum(1 for m in rd_posts if REDDIT_POS_RX.search(m["text"]))
    is_mixed = has_rd and neg_hits > 0 and neg_hits >= pos_hits

    creators_pts = min(40, int(round(40.0 * math.log1p(unique_creators) / math.log1p(10))))
    views_pts = min(30, int(round(30.0 * math.log1p(effective_reach) / math.log1p(2_000_000))))

    if (has_tt or has_ig) and has_rd:
        if is_mixed:
            cross_pts = 12
            sentiment = "Mixed Reddit Hype"
        else:
            cross_pts = 20
            sentiment = "Reddit Verified"
    elif has_tt and has_ig:
        cross_pts = 15
        sentiment = "Rising on TikTok"
    elif has_rd:
        if is_mixed:
            cross_pts = 11
            sentiment = "Mixed Reddit Hype"
        else:
            cross_pts = 16
            sentiment = "Reddit Verified"
    else:
        cross_pts = 9
        sentiment = "Rising on TikTok"

    min_age = min(float(m.get("age_days") or 90) for m in mentions)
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

    buzz_score = max(20, min(100, creators_pts + views_pts + cross_pts + recency_pts))
    breakdown = {
        "creators": creators_pts,
        "views": views_pts,
        "cross_platform": cross_pts,
        "recency": recency_pts,
    }
    return buzz_score, breakdown, sentiment, unique_creators, total_views, platforms


def select_diverse_top_mentions(mentions: list[dict[str, Any]], limit: int = 3) -> list[dict[str, Any]]:
    def eng_score(m: dict[str, Any]) -> float:
        return (m.get("views") or 0) + (m.get("likes") or 0) * 30 + (m.get("comments") or 0) * 90

    ranked = sorted(mentions, key=eng_score, reverse=True)
    chosen: list[dict[str, Any]] = []
    used_ids: set[str] = set()

    # First pick top 1 from each distinct platform represented
    for plat in ("tiktok", "instagram", "reddit"):
        for m in ranked:
            if m["platform"] == plat and m["post_id"] not in used_ids:
                chosen.append(m)
                used_ids.add(m["post_id"])
                break
        if len(chosen) >= limit:
            break

    # Fill remaining slots by engagement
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


def compile_match_regex(alias: str) -> re.Pattern[str] | None:
    cleaned = norm_text(alias)
    if len(cleaned) < 4 or cleaned in STOP_PLACE_NAMES:
        return None
    # Reject names ending in a lone " s" (matches possessives like "bistro's" -> "bistro s")
    if cleaned.endswith(" s") or cleaned.endswith(" t"):
        return None
    # Single-word names must be >= 5 chars and distinctive to prevent false positives
    if " " not in cleaned and len(cleaned) < 5:
        return None
    # Match either spaced phrase or squashed hashtag form (e.g. "udon shin" or "udonshin")
    squashed = cleaned.replace(" ", "")
    if " " in cleaned and len(squashed) >= 7:
        pattern = rf"(?:\b{re.escape(cleaned)}\b|\b{re.escape(squashed)}\b)"
    else:
        pattern = rf"\b{re.escape(cleaned)}\b"
    return re.compile(pattern, re.IGNORECASE)


def process_city(
    city_slug: str,
    city_meta: dict[str, Any],
    geocode_cache: dict[str, Any],
) -> tuple[list[dict[str, Any]], int, int, int]:
    raw_dir = RAW_SOCIAL_DIR / city_slug
    if not raw_dir.exists():
        return [], 0, 0, 0

    city_file = PUBLIC_CITIES_DIR / f"{city_slug}.json"
    catalog_places: list[dict[str, Any]] = (
        json.loads(city_file.read_text(encoding="utf-8")) if city_file.exists() else []
    )

    # 1. Load & normalize all cached posts for this city
    posts: list[dict[str, Any]] = []
    seen_post_keys: set[str] = set()
    for fpath in sorted(raw_dir.glob("*.json")):
        try:
            doc = json.loads(fpath.read_text(encoding="utf-8"))
        except Exception:
            continue
        plat = doc.get("platform") or ""
        prov = doc.get("provider") or ""
        for raw_item in extract_items_list(doc.get("output")):
            p = normalize_raw_post(raw_item, plat, prov)
            if not p or not p["text"]:
                continue
            pkey = f"{p['platform']}:{p['post_id']}"
            if pkey in seen_post_keys:
                continue
            seen_post_keys.add(pkey)
            p["norm_text"] = norm_text(p["text"])
            posts.append(p)

    if not posts:
        return [], 0, 0, 0

    city_name = city_meta.get("name") or city_slug.title()
    country = city_meta.get("country") or ""
    city_lat = float(city_meta.get("lat") or 0.0)
    city_lon = float(city_meta.get("lon") or 0.0)

    # 2. Match posts against existing city catalog places
    matched_mentions: dict[str, list[dict[str, Any]]] = defaultdict(list)
    catalog_by_id = {p["id"]: p for p in catalog_places}
    catalog_norm_names: dict[str, str] = {}

    for p in catalog_places:
        raw_name = str(p.get("name") or "").strip()
        # Strip parenthetical branch suffixes for clean matching e.g. "Guay Jub Mr. Joe (Bang Kho Laem)"
        base_name = re.sub(r"\s*\([^)]*\)\s*", " ", raw_name).strip()
        n_base = norm_text(base_name)
        if not n_base:
            continue
        catalog_norm_names[n_base] = p["id"]
        rx = compile_match_regex(base_name)
        if not rx:
            continue
        for post in posts:
            if rx.search(post["norm_text"]):
                matched_mentions[p["id"]].append(post)

    # 3. Match net-new viral candidates (strictly backed by actual fetched posts!)
    discovery_mentions: dict[str, tuple[dict[str, Any], list[dict[str, Any]]]] = {}
    for cand in VIRAL_DISCOVERY_CANDIDATES.get(city_slug, []):
        c_norm = norm_text(cand["name"])
        # Skip if already matched in catalog
        existing_id = catalog_norm_names.get(c_norm)
        if not existing_id:
            for alias in cand.get("aliases", []):
                if norm_text(alias) in catalog_norm_names:
                    existing_id = catalog_norm_names[norm_text(alias)]
                    break

        aliases = [cand["name"], *cand.get("aliases", [])]
        regexes = [r for r in (compile_match_regex(a) for a in aliases) if r is not None]
        if not regexes:
            continue

        hits: list[dict[str, Any]] = []
        for post in posts:
            if any(rx.search(post["norm_text"]) for rx in regexes):
                hits.append(post)

        if not hits:
            continue

        if existing_id and existing_id in catalog_by_id:
            # Merge additional alias hits onto the catalog place (dedup by post_id)
            seen_ids = {m["post_id"] for m in matched_mentions[existing_id]}
            for h in hits:
                if h["post_id"] not in seen_ids:
                    matched_mentions[existing_id].append(h)
                    seen_ids.add(h["post_id"])
        else:
            discovery_mentions[c_norm] = (cand, hits)

    # 4. Also harvest high-signal Instagram geo-tagged specific venues not in catalog/candidates
    ig_loc_groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    city_norm = norm_text(city_name)
    country_norm = norm_text(country)
    for post in posts:
        raw_loc = (post.get("location_name") or "").strip()
        if not raw_loc:
            continue
        # Strip trailing ", City, Country" suffixes from IG geo-tags cleanly
        loc_name = raw_loc.split(",")[0].strip() if "," in raw_loc else raw_loc
        ln = norm_text(loc_name)
        if len(ln) < 5 or ln in STOP_PLACE_NAMES or ln == city_norm or ln == country_norm:
            continue
        if ln.replace(city_norm, "").strip() in ("", country_norm, "city", "uk", "usa", "downtown", "central"):
            continue
        if ln in catalog_norm_names or ln in discovery_mentions:
            continue
        ig_loc_groups[loc_name].append(post)

    for loc_name, loc_posts in ig_loc_groups.items():
        if len(loc_posts) < 1:
            continue
        # Only promote Instagram venue tag if it has real engagement (>= 50 likes or >= 2 posts)
        tot_likes = sum(p.get("likes", 0) for p in loc_posts)
        if len(loc_posts) == 1 and tot_likes < 50:
            continue
        first_geo = next((p for p in loc_posts if p.get("location_lat") is not None), None)
        is_sight_loc = bool(re.search(r"\b(crossing|square|bridge|tower|park|garden|temple|shrine|market|palace|museum|street|pier|alley)\b", loc_name, re.I))
        cand = {
            "name": loc_name,
            "category": "sight" if is_sight_loc else "dining",
            "subtype": "landmark" if is_sight_loc else "bistro",
            "neighborhood": city_name,
            "price_tier": 1 if is_sight_loc else 2,
            "lat": first_geo["location_lat"] if first_geo else None,
            "lon": first_geo["location_lon"] if first_geo else None,
        }
        discovery_mentions[norm_text(loc_name)] = (cand, loc_posts)

    # 5. Build final unified Social Buzz entries
    social_entries: list[dict[str, Any]] = []
    matched_count = 0
    discovery_count = 0

    # 5A. Catalog-matched venues
    for place_id, mentions in matched_mentions.items():
        place = catalog_by_id[place_id]
        buzz, breakdown, sentiment, creators, views, platforms = score_venue_mentions(mentions)
        guide_match = place.get("guide_label")
        top_mentions = select_diverse_top_mentions(mentions, limit=3)
        hook = build_viral_hook(place["name"], mentions, sentiment, guide_match)

        social_obj = {
            "id": f"{city_slug}-{slugify(place['name'])}",
            "matched_place_id": place_id,
            "name": place["name"],
            "city_slug": city_slug,
            "category": map_catalog_category(place.get("category") or "restaurant"),
            "subtype": infer_catalog_subtype(place),
            "neighborhood": extract_neighborhood_from_place(place, city_name),
            "price_tier": int(place.get("price_tier") or 2),
            "price_label": place.get("price_label") or "$$",
            "lat": place.get("lat"),
            "lon": place.get("lon"),
            "buzz_score": buzz,
            "creator_count": creators,
            "total_views": views,
            "platforms": platforms,
            "sentiment_tag": sentiment,
            "viral_hook": hook,
            "guide_match": guide_match,
            "score_breakdown": breakdown,
            "top_mentions": top_mentions,
        }
        social_entries.append(social_obj)
        matched_count += 1

        # Attach concise social telemetry onto the catalog place JSON itself
        place["social"] = {
            "buzz_score": buzz,
            "creator_count": creators,
            "total_views": views,
            "platforms": platforms,
            "sentiment_tag": sentiment,
            "viral_hook": hook,
            "guide_match": guide_match,
            "score_breakdown": breakdown,
            "top_mentions": top_mentions,
        }

    # 5B. Net-new Social Discovery venues (geocoded cleanly via cached Nominatim)
    for _, (cand, mentions) in discovery_mentions.items():
        buzz, breakdown, sentiment, creators, views, platforms = score_venue_mentions(mentions)
        lat = cand.get("lat")
        lon = cand.get("lon")
        if lat is None or lon is None:
            lat, lon = geocode_venue(
                cand["name"],
                cand.get("neighborhood", ""),
                city_name,
                country,
                city_lat,
                city_lon,
                geocode_cache,
            )

        pt = int(cand.get("price_tier") or 2)
        price_lbl = ["$", "$$", "$$$", "$$$$"][max(0, min(3, pt - 1))]
        top_mentions = select_diverse_top_mentions(mentions, limit=3)
        hook = build_viral_hook(cand["name"], mentions, sentiment, None)

        social_entries.append({
            "id": f"{city_slug}-{slugify(cand['name'])}",
            "matched_place_id": None,
            "name": cand["name"],
            "city_slug": city_slug,
            "category": cand.get("category") or "dining",
            "subtype": cand.get("subtype") or "bistro",
            "neighborhood": cand.get("neighborhood") or city_name,
            "price_tier": pt,
            "price_label": price_lbl,
            "lat": lat,
            "lon": lon,
            "buzz_score": buzz,
            "creator_count": creators,
            "total_views": views,
            "platforms": platforms,
            "sentiment_tag": sentiment,
            "viral_hook": hook,
            "guide_match": None,
            "score_breakdown": breakdown,
            "top_mentions": top_mentions,
        })
        discovery_count += 1

    # Deduplicate by normalized name (keep highest buzz_score / matched catalog item)
    dedup: dict[str, dict[str, Any]] = {}
    for item in social_entries:
        key = norm_text(item["name"])
        prev = dedup.get(key)
        if not prev or (item["buzz_score"], bool(item["matched_place_id"])) > (prev["buzz_score"], bool(prev["matched_place_id"])):
            dedup[key] = item

    final_list = sorted(
        dedup.values(),
        key=lambda x: (-x["buzz_score"], -x["creator_count"], -x["total_views"], x["name"]),
    )[:40]

    # Persist updated catalog city JSON with attached social telemetry
    if city_file.exists() and matched_count > 0:
        city_file.write_text(json.dumps(catalog_places, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    return final_list, len(posts), matched_count, discovery_count


def main() -> int:
    if not CITIES_INDEX_PATH.exists():
        print("[ERROR] public/data/cities_index.json not found. Run scripts/02_build_index.py first.")
        return 1

    cities_index = json.loads(CITIES_INDEX_PATH.read_text(encoding="utf-8"))
    city_meta_by_slug = {c["slug"]: c for c in cities_index}

    ledger = {}
    if LEDGER_PATH.exists():
        try:
            ledger = json.loads(LEDGER_PATH.read_text(encoding="utf-8"))
        except Exception:
            ledger = {}

    geocode_cache = load_geocode_cache()
    PUBLIC_SOCIAL_DIR.mkdir(parents=True, exist_ok=True)

    social_index_rows: list[dict[str, Any]] = []
    total_social_venues = 0
    total_raw_posts = 0
    total_matched = 0
    total_discoveries = 0

    city_dirs = sorted(p for p in RAW_SOCIAL_DIR.iterdir() if p.is_dir()) if RAW_SOCIAL_DIR.exists() else []
    print("\n=== Building Walkish Social Buzz Index ===")
    print(f"{'CITY':<14} {'RAW POSTS':>10} {'MATCHED':>9} {'NET-NEW':>9} {'TOTAL BUZZ':>11} {'TOP BUZZ':>9}")
    print("-" * 68)

    social_counts_by_slug: dict[str, int] = {}

    for cdir in city_dirs:
        slug = cdir.name
        cmeta = city_meta_by_slug.get(slug)
        if not cmeta:
            continue
        entries, n_posts, n_matched, n_disc = process_city(slug, cmeta, geocode_cache)
        out_file = PUBLIC_SOCIAL_DIR / f"{slug}.json"
        out_file.write_text(json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")

        top_buzz = entries[0]["buzz_score"] if entries else 0
        social_counts_by_slug[slug] = len(entries)
        if entries:
            social_index_rows.append({
                "slug": slug,
                "name": cmeta["name"],
                "social_count": len(entries),
                "top_buzz": top_buzz,
            })

        total_social_venues += len(entries)
        total_raw_posts += n_posts
        total_matched += n_matched
        total_discoveries += n_disc

        print(f"{cmeta['name']:<14} {n_posts:>10} {n_matched:>9} {n_disc:>9} {len(entries):>11} {top_buzz:>9}")

    print("-" * 68)

    # Write public/data/social/index.json
    (PUBLIC_SOCIAL_DIR / "index.json").write_text(
        json.dumps(social_index_rows, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    # Update public/data/cities_index.json with social_count per city
    for cobj in cities_index:
        cobj["social_count"] = social_counts_by_slug.get(cobj["slug"], 0)
    CITIES_INDEX_PATH.write_text(
        json.dumps(cities_index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
    )

    # Update public/data/manifest.json with Monid last-synced timestamp and spend
    if MANIFEST_PATH.exists():
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        manifest["monid_social"] = {
            "last_synced_at": ledger.get("updated_at") or datetime.now(timezone.utc).isoformat(),
            "total_spent_usd": round(float(ledger.get("total_spent_usd") or 0.0), 6),
            "max_budget_usd": float(ledger.get("max_budget_usd") or 0.50),
            "cities_synced": [r["slug"] for r in social_index_rows],
            "total_social_venues": total_social_venues,
            "matched_catalog_venues": total_matched,
            "net_new_discoveries": total_discoveries,
        }
        sources = manifest.setdefault("sources", {})
        sources["monid"] = {
            "label": "Monid Social Trends (TikTok · IG · Reddit)",
            "raw_rows": total_raw_posts,
            "indexed_rows": total_social_venues,
            "file": "data/raw/social/spend_ledger.json",
        }
        MANIFEST_PATH.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")

    print(
        f"Done: {total_social_venues} social buzz venues across {len(social_index_rows)} cities "
        f"({total_matched} matched catalog + {total_discoveries} net-new discoveries; "
        f"Monid spend: ${float(ledger.get('total_spent_usd') or 0.0):.5f} USD).\n"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
