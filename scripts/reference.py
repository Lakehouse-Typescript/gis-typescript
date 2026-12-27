"""Independent local oracle for the portable JS implementation."""
import json
import sys
from pathlib import Path
import shapefile
import shapely
from shapely.geometry import shape
import pyproj
import pyogrio
import pyogrio.raw
import numpy as np

case = json.load(sys.stdin)
root = Path(sys.argv[1])
geod = pyproj.Geod(ellps="WGS84")
out = {"versions": {"GEOS": shapely.geos_version_string,
                    "PROJ": pyproj.proj_version_str, "GDAL": pyogrio.__gdal_version_string__, "PyShp": shapefile.__version__}}

def metrics(a, b, overlays):
    left, right = shape(a), shape(b)
    expected = {
        "intersection": left.intersection(right),
        "union": left.union(right),
        "difference": left.difference(right),
        "symmetricDifference": left.symmetric_difference(right),
    }
    for name, geom in expected.items():
        candidate = shape(overlays[name])
        # Compare full sets, allowing sub-nanounit variation at computed intersections.
        if not geom.equals(candidate):
            a_grid = shapely.set_precision(geom, 1e-9)
            b_grid = shapely.set_precision(candidate, 1e-9)
            assert a_grid.equals(b_grid), (name, left, right, candidate, geom)
    return {
        "intersects": left.intersects(right),
        "within": left.within(right),
        "contains": left.contains(right),
        "touches": left.touches(right),
        "equals": left.equals(right),
        "disjoint": left.disjoint(right),
        "overlaps": left.overlaps(right),
        "covers": left.covers(right),
        "coveredBy": left.covered_by(right),
        "crosses": left.crosses(right),
        "planarDistance": left.distance(right),
        "relate": left.relate(right),
        **{name: geom.area for name, geom in expected.items()},
    }

out["pairs"] = [metrics(a, b, overlay) for (a, b), overlay in zip(case["pairs"], case["overlays"], strict=True)]
out["projection"] = [pyproj.Transformer.from_crs(4326, code, always_xy=True).transform(*xy)
                     for xy, code in case["projection"]]
out["inverse"] = [geod.inv(*a, *b, return_back_azimuth=False) for a, b in case["inverse"]]
out["areas"] = [abs(geod.geometry_area_perimeter(shape(g))[0]) for g in case["areas"]]
out["wkb"] = []
for item in case["binary"]:
    g = shapely.from_wkb(item["hex"])
    assert shapely.get_srid(g) == 4326
    assert g.equals_exact(shape(item["input"]), tolerance=0)
    assert g.has_z == shape(item["input"]).has_z
    out["wkb"].append(shapely.to_wkb(g, byte_order=0, include_srid=True, hex=True))

with shapefile.Reader(str(root / "shapes.shp"), encoding="utf-8") as reader:
    assert len(reader) == 3
    assert reader.shape(0).shapeType == shapefile.POLYGON
    assert reader.shape(1).shapeType == shapefile.NULL
    for i in (0, 2):
        assert shape(reader.shape(i).__geo_interface__).equals(shape(case["shapes"][i]["geometry"]))
        assert reader.record(i).as_dict() == case["shapes"][i]["properties"]
with shapefile.Writer(str(root / "paths"), shapeType=shapefile.POLYLINEZ) as writer:
    writer.field("city", "C", 24)
    writer.field("value", "N", 8, 2)
    writer.linez([[[1, 2, 0], [3, 4, 8]], [[5, 6, 10], [6, 7, 11]]])
    writer.record("München", -12.75)
    writer.null()
    writer.record("空", None)
meta, _, geoms, columns = pyogrio.raw.read(root / "heights.shp")
assert meta["crs"] == "EPSG:32633", meta
assert [v[2] for v in shapely.from_wkb(geoms[0]).coords] == [-2, 0, 8]
assert columns[0].tolist() == ["path"]
for crs in [4326, 3857, 32633, 32755]:
    meta, ids, geoms, columns = pyogrio.raw.read(
        root / "output.gpkg", layer="sites_"+str(crs), return_fids=True)
    assert meta["crs"] == "EPSG:"+str(crs), meta
    assert ids.tolist() == [1, 8]
    assert shapely.from_wkb(geoms[0]).equals_exact(shapely.Point(1, 2), 0)
    assert geoms[1] is None
    assert columns[0].tolist() == ["Río", "駅"]
    assert columns[1].tolist() == [True, False]
    assert columns[2].tolist() == [3.125, -29.25]
pyogrio.raw.write(root / "input.gpkg",
    np.array([shapely.to_wkb(shapely.Point(1, 2, 3)), None], dtype=object),
    [np.array(["Park", "Port"]), np.array([5, -2], dtype="int64")], ["place", "value"],
    layer="spots", driver="GPKG", geometry_type="Point Z", crs="EPSG:4326")
json.dump(out, sys.stdout, allow_nan=False)
