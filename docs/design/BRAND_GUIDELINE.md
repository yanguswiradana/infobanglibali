# Info Bangli Bali — Brand guideline for frontend
Source: user-supplied Infobanglibali Brand Guideline (MD and PDF, 27 November 2026). [Source Markdown](brand/SOURCE_GUIDELINE.md) retained as reference; its localhost logo URL is historical, not a usable runtime asset. Applied as supplied visual reference for local prototype; formal client brand approval remains separate. No invented logo or claims of verified audience analytics.
## Identity
Informative, community-centric, cultural, local, trustworthy. Primary target segment in guideline: residents of Bangli and Bali aged 18–45, interested in local news, ceremonies, community events and local tourism. Broader PRD audiences (visitors, businesses, staff) retained. Voice: informative, friendly, direct, relevant, inspiring; clear Indonesian, local terms with context, accurate factual wording, constructive culture/tourism coverage.
## Color tokens
| Token | Name | HEX | Use |
|---|---|---|---|
| brand-primary | Bangli Green | #8BC53E | highlights, navigation accents, primary actions with dark text |
| brand-secondary | Info Blue-Grey | #34505C | headings, contrast, professional surfaces |
| brand-cream | Samoyed Cream | #F3E6DB | warm supporting surface |
| brand-forest | Forest Green | #455339 | emphasis, dark text |
| brand-beige | Soft Beige | #D6D1BD | neutral supporting surfaces |
Use white/near-white and dark neutral text as implementation support, not additional official brand colors. Check WCAG AA contrast on actual pairs; no white small text on Bangli Green without verified contrast. Semantic success/error/warning independent of brand accent; never color-only state.
## Typography
Montserrat 600/700 for headings; Open Sans 400/600 for body. Verify licensed font files and local hosting before bundling; fallback system sans if assets unavailable. Do not use runtime external font calls in offline demo.
## Logo
Primary mark from supplied PDF/MD, monochrome for print as specified. Clear space X = one third of symbol height; minimum 85px digital / 20mm print. Preserve aspect ratio and original colors, no reconstruction, distortion or invented mark. Source MD logo URL is localhost, not portable. Use the repository [verified demo PNG](brand/logo-demo.png) and [asset manifest](brand/ASSET_MANIFEST.md) for FE-00. It is a palette-optimized 256px derivative of the supplied PDF extraction, not an official high-resolution master. Preserve its proportions and verify minimum visible symbol size; final original asset/rights approval remains a release gate. Social placement guideline: Instagram top-center 1:1; Facebook bottom-right 16:9; TikTok top-left 9:16; these are social rules, not mandatory website logo positions.
## Application
Portal: editorial hierarchy, strong mobile readability, restrained accent, reserved ad slots. CMS: neutral work surface, brand accent on active navigation/actions, accessible focus and states. No changes to PRD, security or approved architecture. Benchmark reference Kabar Bali Terkini visual verification still pending. Source guideline describes limitations of Instagram screenshot analysis; do not imply live audience metrics or verified engagement.
