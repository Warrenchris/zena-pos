# Zabi One brand kit

Mark: an isometric hexagon with a Z-shaped channel cut through it. Name: **Zabi One** ("Zabi" charcoal, "One" terracotta).
Tagline: *Everything in your business. One place.*

## Files
| File | Use |
|---|---|
| `svg/zabi-logo-primary.svg` | Landing pages, documents, anywhere there is room for the tagline |
| `svg/zabi-logo-horizontal.svg` | Headers and toolbars (slanted "One" tag, hexagon dot on the i) |
| `svg/zabi-logo-stacked.svg` | Splash screens, login, packaging, square spaces |
| `svg/zabi-icon.svg` | The mark alone (transparent channel) |
| `svg/zabi-favicon.svg` | App-icon style: orange rounded square, white mark |
| `svg/*-reversed.svg` | For dark backgrounds (white name) |
| `svg/*-mono.svg` | One-colour print, stamps, thermal receipts (the "One" is cut out of the tag) |
| `svg/*-classic*.svg` | Quieter horizontal without the tag, if ever needed |
| `png/`, `favicon.ico` | Raster exports |

In React use `frontend/src/components/brand/ZabiLogo.jsx` (variants: horizontal, stacked, icon). It follows the theme text colour.

## Colours
| Name | Hex | Use |
|---|---|---|
| Terracotta | `#DD7434` | Logo, large graphics, icons, accents |
| Charcoal | `#111111` | The name, body text |
| Cream | `#F7F7F5` | Backgrounds |
| Green | `#286344` | Success states only |

Mark tones (flat): face `#E67E3B`, fold `#CF6A2B`.

**Contrast rule:** white on `#DD7434` is 3.17:1 and terracotta text on cream is 2.96:1. Both fail WCAG AA for normal text.
Use charcoal text on terracotta (5.95:1), or a deeper fill such as `#B8541C` (4.86:1 with white) for buttons.

## Usage
- Clear space around the logo: at least 1/4 of the mark's height on every side.
- Minimum width: horizontal 120 px, stacked 90 px, icon 16 px (favicon).
- Below those sizes use the icon alone.
- Do not recolour, stretch, rotate, add shadows or outlines, or place the colour logo on busy photos.
- On receipts and one-colour print use the `-mono` files and test on the real printer.

## Type
Plus Jakarta Sans (open source, OFL). Logo text is already outlined, so the font is only needed for new text.
