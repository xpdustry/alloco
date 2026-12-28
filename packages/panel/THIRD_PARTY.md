# Third-party code

## ReUI

`src/ui/Badge.ts` and `src/ui/Callout.ts` keep the looks of the badge and alert from the ReUI registry
(https://reui.io, https://github.com/keenthemes/reui), style `base-nova`.

```
MIT License

Copyright (c) 2025 Keenthemes Inc

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## shadcn/ui

The controls in `src/ui/` keep the looks of the shadcn/ui registry, style `base-nova`, on parts of
`effect/ui/kit`. The state variants and `no-scrollbar` in `src/styles/panel.css` come from
`dist/tailwind.css` of the `shadcn` package 4.23.0.

```
MIT License

Copyright (c) 2023 shadcn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Simple Icons

`src/org/BrandIcon.ts` and `src/ui/recipeBrands.ts` carry the marks of Cloudflare, Discord, Git, GitHub, GitLab, Codeberg, Docker, the
Open Containers Initiative, MinIO, Backblaze, Caddy, MariaDB and Uptime Kuma as drawn by Simple Icons 16.41.0
(https://simpleicons.org, https://github.com/simple-icons/simple-icons), released under CC0 1.0
Universal. The Git logo is by Jason Long, licensed under CC BY 3.0
(https://creativecommons.org/licenses/by/3.0/). The marks are trademarks of their owners and name
the service an integration connects to or the software a recipe runs; they imply no endorsement.

## PostgreSQL logo

`src/recipes/marks/postgresql.svg` is the Slonik in its colour form, `PostgreSQL_logo.3colors.svg`
from https://wiki.postgresql.org/wiki/Logo, unmodified. It is not under this repository's licence
but under the PostgreSQL trademark policy (https://www.postgresql.org/about/policies/trademarks/),
which asks that it is not modified. Keep the file as it is.

Postgres, PostgreSQL and the Slonik Logo are trademarks or registered trademarks of the PostgreSQL
Community Association of Canada, and used with their permission.

## PaperMC logos

`src/recipes/marks/papermc.svg` and `src/recipes/marks/velocity.svg` are the official logos of PaperMC
and Velocity from https://assets.papermc.io/brand/, the second with its blank margin cropped. They
are not under this repository's licence but under PaperMC's own terms
(https://docs.papermc.io/misc/assets), which allow showing them for Paper and Velocity in server
selectors and the like, but not altered, and Paper's not sold as part of another product without
permission. Keep the files as they are.

## Grafana, Loki and RustFS logos

These files are unmodified. They name the software a recipe runs, imply no endorsement, and are
trademarks of their owners:

- `src/recipes/marks/grafana.svg` and `src/recipes/marks/loki.svg` are `public/img/grafana_icon.svg`
  and `public/app/features/loki-helpers/loki_icon.svg` of Grafana
  (https://github.com/grafana/grafana), under AGPL-3.0
  (https://www.gnu.org/licenses/agpl-3.0.html). Both are trademarks of Grafana Labs.
- `src/recipes/marks/rustfs.svg` is `assets/logo-symbol.svg` of the RustFS console
  (https://github.com/rustfs/console), under Apache-2.0
  (https://www.apache.org/licenses/LICENSE-2.0). RustFS is a trademark of its owner.

## Game icons

These are the games' own icons, only made smaller. They name the game a recipe runs, imply no
endorsement, and are not under this repository's licence:

- `src/recipes/marks/mindustry.webp` is `core/assets/icons/icon.png` of Mindustry
  (https://github.com/Anuken/Mindustry), by Anuken, under GPL-3.0
  (https://www.gnu.org/licenses/gpl-3.0.html).
- `src/recipes/marks/terraria.webp` is copyright and a trademark of Re-Logic.
- `src/recipes/marks/satisfactory.webp` is copyright and a trademark of Coffee Stain Studios.
- `src/recipes/marks/palworld.webp` is the 128 px Steam client icon of Palworld (app 1623730),
  copyright and a trademark of Pocketpair, Inc.

## Valkey logo

Valkey's mark in `src/ui/recipeBrands.ts` is `static/img/Valkey-logo.svg` of the valkey.io website
(https://github.com/valkey-io/valkey-io.github.io), scaled to a 24 px grid. Valkey is a trademark of
LF Projects, LLC.

```
Copyright 2024 Linux Foundation or its affiliates. All Rights Reserved.


Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

    1. Redistributions of source code must retain the above copyright notice,
       this list of conditions and the following disclaimer.

    2. Redistributions in binary form must reproduce the above copyright
       notice, this list of conditions and the following disclaimer in the
       documentation and/or other materials provided with the distribution.

    3. Neither the name of Django nor the names of its contributors may be used
       to endorse or promote products derived from this software without
       specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Fonts

The panel bundles three typefaces under the SIL Open Font License 1.1:

- **Figtree** (`@fontsource-variable/figtree`), the interface's sans: Copyright 2022 The Figtree
  Project Authors (https://github.com/erikdkennedy/figtree).
- **Paper Mono** (`src/fonts/PaperMono-Variable.woff2`, v1.000), for code, logs and identifiers:
  Copyright 2025 The Paper-Mono.Git Project Authors
  (https://github.com/paper-design/paper-mono.git).
- **Baloo 2** by Ek Type, ExtraBold (800): the `lloco` of the wordmark in `src/ui/AllocoLogo.ts`
  is its outlines, scaled and baked to SVG paths; no font file ships. Copyright 2019 The Baloo 2
  Project Authors (https://github.com/EkType/Baloo2).

```
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```
