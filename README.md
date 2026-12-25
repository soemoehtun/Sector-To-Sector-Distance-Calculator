# Sector to Sector Distance Calculator

Each source sector is matched to the nearest neighbour whose antenna also points back at the source. At a horizontal beamwidth of 65°, the initial bearing in each direction must be within ±32.5° of that sector’s azimuth. Beam edges count and angles wrap across north. The calculation excludes zero-distance pairs and rows without a valid azimuth.

## Use the calculator

1. In **File Input**, choose **All Sectors** for a single dataset or **Source & Neighbour** for two files. With two files, only sectors in the neighbour file are candidates.
2. Supply one row per sector. In **Fields**, map site name, latitude, longitude and azimuth. Use the optional sector ID field to identify individual cells at the same site.
3. In **Export**, set the beamwidth, number of matches per sector and optional distance limit. Click **Calculate & Draw**.
4. Select a beam or search for a sector. The map isolates the source and its nearest match, labels both azimuths and displays the distance along the connection. If you requested more than one result, select a different row in the drawer to switch pairs. **Show all sectors** restores the overview.

## Data and exports

The app reads CSV, TSV, TXT, XLSX, XLS and supported GIS files locally. Use the sample buttons for 300 sectors in one file or 9 source sectors and 300 neighbour sectors in separate files. Map imagery requires an internet connection.

Excel includes source and neighbour IDs, azimuths, rank, distance and match status. Use **Export pair KMZ** on the map to save the visible source and neighbour, including their beam wedges, azimuth arrows and the distance at the midpoint. Choose **Show all sectors** before **Export KMZ** to include all results. In Google Earth, expand **Sector To Sector** and select a pair in the Places panel to switch the visible connection. Reopen a sector-to-sector KMZ to restore the results. Older one-way calculations can supply source rows for a fresh calculation.

## Development

```bash
npm ci
npm run dev
```

## Build & Verification

```bash
npm run build
npx tsc --noEmit
npm run test:imports
npm run test:sector
npm run test:rendering
```

- Open `dist/index.html` directly or run `npm run preview` after building. Both workers are embedded.
- Run `npm run test:kmz` for export and restoration checks.
- After editing the Go engine, run `node scripts/build-wasm.mjs` to test it and regenerate the embedded WebAssembly module.

*Map imagery and basemap tiles belong to their respective providers (Esri World Imagery / World Topo Map and OpenStreetMap contributors).*


