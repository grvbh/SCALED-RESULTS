# THAPAR | Campus World 3D

A walkable 3D model of the Thapar Institute of Engineering & Technology (TIET) campus in Patiala, built from satellite imagery and OpenStreetMap. It follows the same idea as the CANOPY "Imperial Corridor" viewer: satellite data goes through a Blender script into a 3D world that you can orbit or walk through in the browser.

```
thapar-3d/
├── index.html                 → redirects to the walk view
├── viewer/3d/index.html       → the web viewer (three.js, no build step)
├── viewer/3d/app.js
├── viewer/3d/wind-scaled.js   → airflow layer: SCALED surrogate results, streaks, speed colours, probe points
├── viewer/3d/data/            → cache + GLB written by the Blender script (optional)
│   ├── tiet_lod1_semantic_colored.glb → LOD1 campus buildings with heights (used automatically)
│   ├── tiet_scaled_wind.json/.bin    → SCALED-UrbanFlow mean wind, 10 layers of 4 m
│   └── tiet_probes.json              → probe points P01–P10 with model values
└── tools/blender_thapar.py    → satellite + OSM → Blender scene → GLB
```

## 1. Run the viewer

The viewer works with no preparation. It downloads the imagery tiles and the OSM data live in the browser.

> **Don't double-click `index.html`.** Browsers block the viewer on `file://` pages, and it will sit on "Preparing campus world…". Use **start-windows.bat** (Windows) or **start-mac-linux.sh** (Mac/Linux), or the command below. You need Python installed. The first live load takes about 10–60 s, mostly the OpenStreetMap download. After the Blender script has cached the data, loading takes a few seconds.

```bash
# Windows: double-click start-windows.bat
# Mac/Linux: sh start-mac-linux.sh
# or, from this folder:
python serve.py          # opens http://localhost:8123/viewer/3d/?scene=thapar_campus_2km
```

`serve.py` tells the browser never to keep cached copies of the viewer or the wind data. It uses port 8123, or the next free port if 8123 is busy, so an older server left running on port 8000 cannot serve stale files. The panel's wind section reads **"SCALED-UrbanFlow results · viewer build 2026-12-03"**. If you see anything else there, you are looking at an old copy.

**URL parameters** (they mirror the original):

| param | meaning |
|---|---|
| `scene` | `thapar_campus_2km` (default), `thapar_core_1km` (zoom 18, sharper), `patiala_corridor_6km` |
| `pedestrian=1` | start in first-person walk mode |
| `walkrun=1` | start with run lock on |
| `auto=1` | start the auto loop, which walks itself along campus paths |
| `lat`, `lon`, `size`, `zoom` | custom centre (degrees), box size (m), tile zoom |
| `t` | hour of day in IST for the sun, e.g. `t=17.5` |
| `gkey` | Google Map Tiles API key, to use Google satellite imagery (see section 4) |
| `model` | load a GLB instead of the procedural city, e.g. `model=data/thapar_campus_2km.glb` |

**Controls:** In walk mode, click to look around. Use WASD to move, Shift to run, Space to jump, R for run lock, T for the auto loop and Esc to release the mouse. In orbit mode, drag to pan, right-drag to rotate, use the wheel to zoom and click a building to see its info. On phones, use the joystick to move and drag to look. Click the minimap to teleport.

**What is generated:**
- **Ground:** stitched satellite tiles.
- **Buildings:** OSM footprints, extruded using the `height` or `building:levels` tags. Buildings without those tags get an estimated height by type. Roof colours are sampled from the imagery and walls use red-brick tones.
- **Also generated:** roads and paths, water, trees from OSM, and extra trees detected from green canopy pixels in the imagery.
- **Sun:** the sun position is calculated for Patiala, and the shadows match it.
- **Export GLB:** this button saves the scene so you can open it in Blender.

## Wind / airflow layer: SCALED surrogate results

The **Wind (surrogate model)** section of the panel shows the airflow over the campus computed with the **SCALED-UrbanFlow neural surrogate** (VAE + latent U-Net) on the TIET LOD1 buildings. It is laid out like the Bristol 8 km preview. Nothing is solved in the browser: the results are precomputed and load instantly.

- **Controls:**
  - "Show airflow", "Show as moving streaks" and "Speed colours" (slow → fast);
  - a **Height** slider over the saved model layers: 4–8 m, 8–12 m, … 40–44 m, all 4 m thick;
  - "Wind at 10 m", which only rescales the speeds (default 3 m/s).
- **Data:** `viewer/3d/data/tiet_scaled_wind.json` + `.bin` hold the mean of rollout steps 100–200 on a 4 m voxel model, covering 2.0 × 1.0 km. They are placed with the same OSM-id alignment as the LOD1 buildings. If the GLB does not load, building centroids stored with the wind data are matched against OSM instead.
- **Direction is the model's own:** about SW (219°) at 4–8 m, veering to WSW (about 250°) higher up. The 0–4 m layer is left out because its mean flow runs against the wind.
- **Probe points P01–P10:** shown as poles. The panel lists each probe's latitude/longitude and its model speed and direction at the chosen height. "Download probes (.csv)" exports them.
- **Download layer (.npy):** saves the current layer as `(256, 512, 3)` = `[u_east, v_north, speed]` in m/s. Row 0 is the north edge and column 0 the west edge, in the GLB frame.
- **URL params:** `wind=0` (off) · `windU=<m/s at 10 m>` · `windZ=<height in m, e.g. 6>`.

### LOD1 building model (tiet_lod1_semantic_colored.glb)

If `viewer/3d/data/tiet_lod1_semantic_colored.glb` exists, the viewer uses it **instead of the OSM buildings**: for display (semantic colours), building info and walk collisions. The SCALED wind was computed on this geometry. Use `?lod1=data/other.glb` to load a different model of the same kind, or `?lod1=0` to go back to OSM buildings.

- **Expected format:** one node per building named `building_<osmWayId>_<type>`, Z up, X east, Y north, in metres. Footprints are read from the bottom face of each mesh, and heights from its top.
- **Placement:** the viewer matches the OSM way ids in the node names against the OSM buildings it loads, and shifts the model by the median offset. The panel shows how many ids matched and the residual. If no OSM is available, set the model origin with `?lod1Lat=..&lod1Lon=..`; otherwise the origin is put at the scene centre.

**Limitations.** SCALED was trained on other city data and has not been validated against measurements at TIET. Trees, terrain and thermal effects are not modelled, and the mean vertical velocity it reports is probably a model bias. Use the results for patterns (corridors, wakes, sheltered courtyards) and relative speeds.

## 2. The Blender pipeline

`tools/blender_thapar.py` needs no extra packages. It uses only Blender's own Python and numpy.

```bash
blender -b -P tools/blender_thapar.py -- --scene thapar_campus_2km
blender -b -P tools/blender_thapar.py -- --scene thapar_core_1km
blender -b -P tools/blender_thapar.py -- --lat 30.3564 --lon 76.3625 --size 1500 --zoom 18
blender -b -P tools/blender_thapar.py -- --offline        # rebuild from cached data only
```

You can also open the script in Blender's **Scripting** tab and press Run.

It writes these files into `viewer/3d/data/`:
- `<scene>.glb` and `<scene>.blend`: the full model
- `<scene>.sat.jpg` and `.sat.json`: the stitched imagery and its bounds
- `<scene>.osm.json`: the OSM data

When these files exist, the viewer loads them first. That makes it load fast and work offline. Use `?model=data/<scene>.glb` to view the Blender output.

Both the viewer and the script use the same coordinate frame: the origin is the scene centre, X points east, north is Blender +Y (glTF −Z), and units are metres. The GLB therefore lines up exactly with the live data.

## 3. Deploy on GitHub Pages (same as the original)

1. Push the `thapar-3d` folder to a repository, e.g. `thapar-campus-world`.
2. Go to Settings ▸ Pages ▸ Deploy from branch ▸ `main` / root.
3. Open `https://<user>.github.io/thapar-campus-world/viewer/3d/?scene=thapar_campus_2km&pedestrian=1&walkrun=1`.

Commit the `data/` folder if you want the cached version, which loads faster and doesn't depend on Overpass. A 2.4 km scene is about 3–6 MB of JPEG plus about 2 MB of OSM JSON. Leave out `tiles_cache/`.

## 4. About Google satellite imagery

Google's Terms of Service don't allow scraping tiles from Google Maps, such as `mt1.google.com/vt/...` URLs. Repositories built that way get taken down. There are two legitimate routes:

- **Default, no key:** Esri World Imagery. Around Patiala it is usually as sharp as Google, and it is free for non-commercial use with attribution. The attribution is already shown in the panel.
- **Google:** enable the *Map Tiles API* in Google Cloud and create a key restricted to your Pages domain. Then use `?gkey=YOUR_KEY` in the viewer, or `--gkey YOUR_KEY` in Blender. Both use the official `createSession` and `2dtiles` endpoints. Google's photorealistic 3D tiles also use this API.

## 5. Making it accurate for Thapar

The model is only as good as OSM, so the best improvement is to map the campus:

- Go to <https://www.openstreetmap.org/edit#map=17/30.3564/76.3625>, use the Esri imagery layer, trace missing blocks, and add `name=*` and `building:levels=*`. Hostels, academic blocks, the library and the auditorium are good places to start.
- Then run the Blender script without `--offline`, or reload the viewer. The new tags change heights and labels automatically.
- If the whole campus sits too far to one side, adjust the scene centre in `SCENES` (in `app.js` and `blender_thapar.py`). The default is Wikipedia's 30.3564°N, 76.3625°E.

**Attribution:** map data © OpenStreetMap contributors (ODbL). Imagery © Esri, Maxar, Earthstar Geographics, or © Google when the Google key is used.
