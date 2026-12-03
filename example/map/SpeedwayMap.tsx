import * as THREE from "three";
import { mergeGeometries } from "three/examples/jsm/utils/BufferGeometryUtils.js";
import { useEffect, useMemo } from "react";
import { useThree, type ThreeElements } from "@react-three/fiber";
import { CuboidCollider, RigidBody } from "@react-three/rapier";

const TRACK_RADIUS = 340;
const TRACK_STRAIGHT_HALF = (2 * 1609.344 - 2 * Math.PI * TRACK_RADIUS) / 4; // ~270.66 m -> exact 2.0-mile oval

export const SPEEDWAY_TRACK = Object.freeze({
  straightHalf: TRACK_STRAIGHT_HALF,
  radius: TRACK_RADIUS,
  width: 38,
  bankHeight: 24.7, // ~33 deg super-speedway banking in Turns 1-4
  straightBank: 0.06, // ~1.48 m (~2.2 deg) real tri-oval/frontstretch drainage crown (fixes Kimi's straightBank=1!)
});

const GANTRY_CLEAR_H = 9.5;
const BOWL = Object.freeze({ x: -125, z: -75, radius: 44 });
const PAD = Object.freeze({ width: 460, depth: 320, centerZ: -20 });

function mulberry32(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function smootherstep01(x: number): number {
  const t = THREE.MathUtils.clamp(x, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10); // C2 quintic spiral easement: zero jerk entering/exiting 33-deg banking
}

interface StadiumSample {
  point: THREE.Vector3;
  tangent: THREE.Vector3;
  normal: THREE.Vector3;
  curve: number;
}

interface StadiumSampler {
  sample: (distance: number) => StadiumSample;
  totalLength: number;
  straightLength: number;
  arcLength: number;
}

export function createStadiumSampler(
  straightHalf = SPEEDWAY_TRACK.straightHalf,
  radius = SPEEDWAY_TRACK.radius,
  straightBank = SPEEDWAY_TRACK.straightBank,
): StadiumSampler {
  const straightLength = straightHalf * 2;
  const arcLength = Math.PI * radius;
  const totalLength = straightLength * 2 + arcLength * 2;
  // Blend banking smoothly over 95 m of straightaway end + 65 m of turn arc (160 m total spiral easement)
  const straightEase = Math.min(95, straightLength * 0.35);
  const arcEase = Math.min(65, arcLength * 0.15);
  const totalEase = straightEase + arcEase;

  // Signed distance into the nearest turn (>0 inside arc, <0 on straightaway)
  function bankFactor(signedIntoTurn: number): number {
    const u = (signedIntoTurn + straightEase) / totalEase;
    return THREE.MathUtils.lerp(straightBank, 1.0, smootherstep01(u));
  }

  function sample(distance: number): StadiumSample {
    let d = ((distance % totalLength) + totalLength) % totalLength;
    if (d < straightLength) {
      const distToTurn = Math.min(d, straightLength - d);
      return {
        point: new THREE.Vector3(-straightHalf + d, 0, radius),
        tangent: new THREE.Vector3(1, 0, 0),
        normal: new THREE.Vector3(0, 0, 1),
        curve: bankFactor(-distToTurn),
      };
    }
    d -= straightLength;
    if (d < arcLength) {
      const distIntoTurn = Math.min(d, arcLength - d);
      const angle = Math.PI / 2 - d / radius;
      return {
        point: new THREE.Vector3(straightHalf + radius * Math.cos(angle), 0, radius * Math.sin(angle)),
        tangent: new THREE.Vector3(Math.sin(angle), 0, -Math.cos(angle)),
        normal: new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle)),
        curve: bankFactor(distIntoTurn),
      };
    }
    d -= arcLength;
    if (d < straightLength) {
      const distToTurn = Math.min(d, straightLength - d);
      return {
        point: new THREE.Vector3(straightHalf - d, 0, -radius),
        tangent: new THREE.Vector3(-1, 0, 0),
        normal: new THREE.Vector3(0, 0, -1),
        curve: bankFactor(-distToTurn),
      };
    }
    d -= straightLength;
    const distIntoTurn = Math.min(d, arcLength - d);
    const angle = -Math.PI / 2 - d / radius;
    return {
      point: new THREE.Vector3(-straightHalf + radius * Math.cos(angle), 0, radius * Math.sin(angle)),
      tangent: new THREE.Vector3(Math.sin(angle), 0, -Math.cos(angle)),
      normal: new THREE.Vector3(Math.cos(angle), 0, Math.sin(angle)),
      curve: bankFactor(distIntoTurn),
    };
  }

  return { sample, totalLength, straightLength, arcLength };
}

export function bankedHeight(
  s: StadiumSample,
  offset: number,
  width = SPEEDWAY_TRACK.width,
  bankHeight = SPEEDWAY_TRACK.bankHeight,
  lift = 0,
): number {
  const across = THREE.MathUtils.clamp(offset / width + 0.5, 0, 1);
  return 0.14 + s.curve * bankHeight * Math.pow(across, 1.35) + lift;
}

function geometryFrom(positions: number[], uvs: number[], indices: number[]): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Multi-strip progressive parabolic track surface (crossSegments=10 fixes Kimi's 2-vertex chord bug
 * so progressive banking feels silky under ShapeCastWheel and lane ribbons never sink underground).
 */
function createTrackGeometry(
  sampler: StadiumSampler,
  width: number,
  bankHeight: number,
  segments = 720,
  crossSegments = 10,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const stride = crossSegments + 1;

  for (let i = 0; i <= segments; i += 1) {
    const distance = (i / segments) * sampler.totalLength;
    const current = sampler.sample(distance);
    for (let c = 0; c <= crossSegments; c += 1) {
      const v = c / crossSegments;
      const offset = (v - 0.5) * width;
      const px = current.point.x + current.normal.x * offset;
      const pz = current.point.z + current.normal.z * offset;
      const py = bankedHeight(current, offset, width, bankHeight);
      positions.push(px, py, pz);
      uvs.push(distance / 18, v);
    }
    if (i < segments) {
      const row0 = i * stride;
      const row1 = (i + 1) * stride;
      for (let c = 0; c < crossSegments; c += 1) {
        const a = row0 + c;
        const b = row0 + c + 1;
        const d = row1 + c;
        const e = row1 + c + 1;
        indices.push(a, b, d, d, b, e);
      }
    }
  }
  return geometryFrom(positions, uvs, indices);
}

function createRibbonGeometry(
  sampler: StadiumSampler,
  offset: number,
  ribbonWidth: number,
  width: number,
  bankHeight: number,
  lift = 0.035,
  segments = 480,
  start = 0,
  end = sampler.totalLength,
  crossSegments = 2,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const stride = crossSegments + 1;
  for (let i = 0; i <= segments; i += 1) {
    const distance = start + (i / segments) * (end - start);
    const current = sampler.sample(distance);
    for (let c = 0; c <= crossSegments; c += 1) {
      const v = c / crossSegments;
      const lateral = offset + (v - 0.5) * ribbonWidth;
      const px = current.point.x + current.normal.x * lateral;
      const pz = current.point.z + current.normal.z * lateral;
      const py = bankedHeight(current, lateral, width, bankHeight, lift);
      positions.push(px, py, pz);
      uvs.push(distance / 8, v);
    }
    if (i < segments) {
      const row0 = i * stride;
      const row1 = (i + 1) * stride;
      for (let c = 0; c < crossSegments; c += 1) {
        const a = row0 + c;
        const b = row0 + c + 1;
        const d = row1 + c;
        const e = row1 + c + 1;
        indices.push(a, b, d, d, b, e);
      }
    }
  }
  return geometryFrom(positions, uvs, indices);
}

function createCurbsGeometry(
  sampler: StadiumSampler,
  offset: number,
  curbWidth: number,
  width: number,
  bankHeight: number,
  segments = 360,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const colors: number[] = [];
  const red = new THREE.Color(0xc94f3e);
  const white = new THREE.Color(0xe9e8d9);
  for (let i = 0; i < segments; i += 1) {
    const baseVertex = positions.length / 3;
    const color = i % 2 ? white : red;
    for (let end = 0; end < 2; end += 1) {
      const current = sampler.sample(((i + end) / segments) * sampler.totalLength);
      for (let side = 0; side < 2; side += 1) {
        const lateral = offset + (side - 0.5) * curbWidth;
        const point = current.point.clone().addScaledVector(current.normal, lateral);
        point.y = bankedHeight(current, lateral, width, bankHeight, 0.05);
        positions.push(point.x, point.y, point.z);
        uvs.push(end, side);
        colors.push(color.r, color.g, color.b);
      }
    }
    indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex + 2, baseVertex + 1, baseVertex + 3);
  }
  const geometry = geometryFrom(positions, uvs, indices);
  geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  return geometry;
}

function createWallGeometry(
  sampler: StadiumSampler,
  offset: number,
  wallHeight: number,
  thickness: number,
  width: number,
  bankHeight: number,
  baseLift = 0,
  segments = 480,
  start = 0,
  end = sampler.totalLength,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const addQuad = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3) => {
    const base = positions.length / 3;
    [a, b, c, d].forEach((pt, idx) => {
      positions.push(pt.x, pt.y, pt.z);
      uvs.push(idx < 2 ? 0 : 1, idx % 2);
    });
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  for (let i = 0; i < segments; i += 1) {
    const d0 = start + (i / segments) * (end - start);
    const d1 = start + ((i + 1) / segments) * (end - start);
    const s0 = sampler.sample(d0);
    const s1 = sampler.sample(d1);
    const p00 = s0.point.clone().addScaledVector(s0.normal, offset - thickness / 2);
    const p01 = s0.point.clone().addScaledVector(s0.normal, offset + thickness / 2);
    const p10 = s1.point.clone().addScaledVector(s1.normal, offset - thickness / 2);
    const p11 = s1.point.clone().addScaledVector(s1.normal, offset + thickness / 2);
    p00.y = p01.y = bankedHeight(s0, offset, width, bankHeight, baseLift);
    p10.y = p11.y = bankedHeight(s1, offset, width, bankHeight, baseLift);
    const q00 = p00.clone().add(new THREE.Vector3(0, wallHeight, 0));
    const q01 = p01.clone().add(new THREE.Vector3(0, wallHeight, 0));
    const q10 = p10.clone().add(new THREE.Vector3(0, wallHeight, 0));
    const q11 = p11.clone().add(new THREE.Vector3(0, wallHeight, 0));
    addQuad(p00, p10, q10, q00);
    addQuad(p11, p01, q01, q11);
    addQuad(q00, q10, q11, q01);
  }
  return geometryFrom(positions, uvs, indices);
}

/** Outer SAFER retaining wall skirt dynamically reaches from ground (-0.4m) to 2.2m above the outer track lip. */
function createOuterRetainingWallGeometry(
  sampler: StadiumSampler,
  offset: number,
  lipAboveTrack: number,
  thickness: number,
  width: number,
  bankHeight: number,
  segments = 640,
): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const addQuad = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3, d: THREE.Vector3) => {
    const base = positions.length / 3;
    [a, b, c, d].forEach((pt, idx) => {
      positions.push(pt.x, pt.y, pt.z);
      uvs.push(idx < 2 ? 0 : 1, idx % 2);
    });
    indices.push(base, base + 2, base + 1, base, base + 3, base + 2);
  };
  for (let i = 0; i < segments; i += 1) {
    const d0 = (i / segments) * sampler.totalLength;
    const d1 = ((i + 1) / segments) * sampler.totalLength;
    const s0 = sampler.sample(d0);
    const s1 = sampler.sample(d1);
    const topY0 = bankedHeight(s0, width / 2, width, bankHeight, lipAboveTrack);
    const topY1 = bankedHeight(s1, width / 2, width, bankHeight, lipAboveTrack);
    const p00 = s0.point.clone().addScaledVector(s0.normal, offset - thickness / 2).setY(-0.4);
    const p01 = s0.point.clone().addScaledVector(s0.normal, offset + thickness / 2).setY(-0.4);
    const p10 = s1.point.clone().addScaledVector(s1.normal, offset - thickness / 2).setY(-0.4);
    const p11 = s1.point.clone().addScaledVector(s1.normal, offset + thickness / 2).setY(-0.4);
    const q00 = p00.clone().setY(topY0);
    const q01 = p01.clone().setY(topY0);
    const q10 = p10.clone().setY(topY1);
    const q11 = p11.clone().setY(topY1);
    addQuad(p00, p10, q10, q00);
    addQuad(p11, p01, q01, q11);
    addQuad(q00, q10, q11, q01);
  }
  return geometryFrom(positions, uvs, indices);
}

function createWedgeGeometry(width: number, length: number, height: number): THREE.BufferGeometry {
  const x0 = -length / 2;
  const x1 = length / 2;
  const z0 = -width / 2;
  const z1 = width / 2;
  const points = [
    [x0, 0, z0], [x0, 0, z1], [x1, 0, z0], [x1, 0, z1], [x1, height, z0], [x1, height, z1],
  ];
  const faces = [
    0, 2, 1, 2, 3, 1,
    0, 4, 2,
    1, 3, 5,
    0, 1, 4, 1, 5, 4,
    4, 5, 3, 4, 3, 2,
  ];
  const positions = points.flat();
  const uvs = points.flatMap(([x, y, z]) => [(x - x0) / length, (z - z0 + y) / width]);
  const geometry = geometryFrom(positions, uvs, faces).toNonIndexed();
  geometry.computeVertexNormals();
  return geometry;
}

function createBumpGeometry(width: number, length: number, height: number, segments = 12): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const u = i / segments;
    const x = (u - 0.5) * length;
    const y = Math.sin(u * Math.PI) * height;
    positions.push(x, y, -width / 2, x, y, width / 2);
    uvs.push(u, 0, u, 1);
    if (i < segments) {
      const a = i * 2;
      indices.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
    }
  }
  return geometryFrom(positions, uvs, indices);
}

function createHalfpipeGeometry(length: number, radius: number, segments = 48): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let i = 0; i <= segments; i += 1) {
    const angle = -Math.PI / 2 + (i / segments) * Math.PI;
    const y = radius * (1 - Math.cos(angle));
    const z = radius * Math.sin(angle);
    positions.push(-length / 2, y, z, length / 2, y, z);
    uvs.push(0, i / segments, 1, i / segments);
    if (i < segments) {
      const a = i * 2;
      indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  return geometryFrom(positions, uvs, indices);
}

function createBowlGeometry(radius: number, rings = 28, segments = 72): THREE.BufferGeometry {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  for (let ring = 0; ring <= rings; ring += 1) {
    const r = (radius * ring) / rings;
    const y = -Math.sqrt(Math.max(0, radius * radius - r * r));
    for (let segment = 0; segment <= segments; segment += 1) {
      const angle = (segment / segments) * Math.PI * 2;
      positions.push(Math.cos(angle) * r, y, Math.sin(angle) * r);
      uvs.push(0.5 + (Math.cos(angle) * ring) / rings / 2, 0.5 + (Math.sin(angle) * ring) / rings / 2);
      if (ring < rings && segment < segments) {
        const a = ring * (segments + 1) + segment;
        const b = a + segments + 1;
        // Upward (+Y) inward-facing bowl winding so Rapier ray/shape casts hit cleanly from above
        indices.push(a, b, a + 1, b, b + 1, a + 1);
      }
    }
  }
  return geometryFrom(positions, uvs, indices);
}

function horizontalShapeGeometry(shape: THREE.Shape, curveSegments = 48): THREE.BufferGeometry {
  const geometry = new THREE.ShapeGeometry(shape, curveSegments);
  geometry.rotateX(-Math.PI / 2);
  geometry.computeVertexNormals();
  return geometry;
}

function circleHole(x: number, z: number, radius: number): THREE.Path {
  const hole = new THREE.Path();
  hole.absarc(x, -z, radius, 0, Math.PI * 2, true);
  return hole;
}

function canvasTexture(
  size: number,
  paint: (ctx: CanvasRenderingContext2D, sz: number) => void,
  repeat: [number, number] = [1, 1],
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  paint(ctx, size);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(...repeat);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.anisotropy = 4;
  return texture;
}

function noisySurface(seed: number, base: string, flecks: string[], repeat: [number, number]): THREE.CanvasTexture {
  const random = mulberry32(seed);
  return canvasTexture(
    128,
    (ctx, size) => {
      ctx.fillStyle = base;
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 1900; i += 1) {
        const shade = flecks[Math.floor(random() * flecks.length)]!;
        const pixel = random() > 0.82 ? 2 : 1;
        ctx.globalAlpha = 0.12 + random() * 0.3;
        ctx.fillStyle = shade;
        ctx.fillRect(random() * size, random() * size, pixel, pixel);
      }
      ctx.globalAlpha = 1;
    },
    repeat,
  );
}

function createLabelTexture(
  text: string,
  options: {
    width?: number;
    height?: number;
    background?: string;
    color?: string;
    accent?: string;
    fontSize?: number;
  } = {},
): THREE.CanvasTexture {
  const {
    width = 512,
    height = 128,
    background = "#e8e6d9",
    color = "#18313a",
    accent = "#e25c43",
    fontSize = 58,
  } = options;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, width, Math.max(7, height * 0.09));
  ctx.fillStyle = color;
  ctx.font = `700 ${fontSize}px "Arial Narrow", "Trebuchet MS", sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, width / 2, height * 0.57, width * 0.92);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.NearestFilter;
  texture.anisotropy = 4;
  return texture;
}

export function SpeedwayMap(props: ThreeElements["group"]) {
  const scene = useThree((s) => s.scene);

  // Set atmospheric Mile High horizon & fog while SpeedwayMap is mounted
  useEffect(() => {
    const prevBg = scene.background;
    const prevFog = scene.fog;
    const horizon = new THREE.Color(0xc2d1c8);
    scene.background = horizon;
    scene.fog = new THREE.Fog(horizon, 1600, 4600);
    return () => {
      scene.background = prevBg;
      scene.fog = prevFog;
    };
  }, [scene]);

  const built = useMemo(() => {
    const sampler = createStadiumSampler();
    const { width, bankHeight, radius, straightHalf } = SPEEDWAY_TRACK;

    const asphaltMap = noisySurface(41, "#596064", ["#30383c", "#92948e", "#697174"], [32, 3]);
    const concreteMap = noisySurface(82, "#b7b7aa", ["#6c746f", "#e2dfcc", "#969b91"], [7, 7]);
    const groundMap = noisySurface(123, "#a29e81", ["#70785c", "#c9b98c", "#8b8b70"], [90, 90]);
    const padMap = noisySurface(164, "#969e99", ["#5b6864", "#c8c8b8", "#7f8983"], [28, 28]);
    const checkerMap = canvasTexture(
      128,
      (ctx, sz) => {
        const cells = 8;
        const cell = sz / cells;
        for (let z = 0; z < cells; z += 1) {
          for (let x = 0; x < cells; x += 1) {
            ctx.fillStyle = (x + z) % 2 ? "#e8e7dc" : "#263238";
            ctx.fillRect(x * cell, z * cell, cell, cell);
          }
        }
      },
      [1, 6],
    );

    const decal = (mat: THREE.MeshStandardMaterial, factor: number, units: number) => {
      mat.depthWrite = true;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = factor;
      mat.polygonOffsetUnits = units;
      return mat;
    };

    const mats = {
      asphalt: new THREE.MeshStandardMaterial({ map: asphaltMap, color: 0xdde0db, roughness: 0.95 }),
      asphaltDecal: decal(new THREE.MeshStandardMaterial({ map: asphaltMap, color: 0xdde0db, roughness: 0.95 }), -1, -1),
      concrete: new THREE.MeshStandardMaterial({ map: concreteMap, color: 0xd7d5c7, roughness: 0.93 }),
      concreteDark: new THREE.MeshStandardMaterial({ map: concreteMap, color: 0x8b9893, roughness: 0.96 }),
      pad: new THREE.MeshStandardMaterial({ map: padMap, color: 0xc2c8bd, roughness: 0.94 }),
      ground: new THREE.MeshStandardMaterial({ map: groundMap, color: 0xc8bea0, roughness: 1 }),
      curb: decal(new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.82 }), -1, -1),
      whitePaint: decal(new THREE.MeshStandardMaterial({ color: 0xe9e8d9, roughness: 0.8 }), -2, -2),
      yellowPaint: new THREE.MeshStandardMaterial({ color: 0xf1bb45, roughness: 0.78 }),
      redPaint: new THREE.MeshStandardMaterial({ color: 0xc94f3e, roughness: 0.82 }),
      tealPaint: new THREE.MeshStandardMaterial({ color: 0x267d81, roughness: 0.76 }),
      darkMetal: new THREE.MeshStandardMaterial({ color: 0x26373c, roughness: 0.68, metalness: 0.28 }),
      lightMetal: new THREE.MeshStandardMaterial({ color: 0x9ca9a5, roughness: 0.62, metalness: 0.22 }),
      checker: decal(new THREE.MeshStandardMaterial({ map: checkerMap, roughness: 0.85 }), -2, -2),
      lampLens: new THREE.MeshStandardMaterial({ color: 0xf1e7c5, emissive: 0xd9c992, emissiveIntensity: 0.4, roughness: 0.42 }),
      fence: new THREE.MeshStandardMaterial({
        color: 0x81908d,
        roughness: 0.7,
        transparent: true,
        opacity: 0.24,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
      bowlSurface: new THREE.MeshStandardMaterial({ map: concreteMap, color: 0xaebdb5, roughness: 0.9, side: THREE.DoubleSide }),
      pipeSurface: new THREE.MeshStandardMaterial({ map: concreteMap, color: 0xc7c9ba, roughness: 0.9, side: THREE.DoubleSide }),
    };

    // 1. Collidable Drivable Trimeshes (localized short-edge triangles so Rapier BVH prunes in <0.3 ms)
    const trackGeo = createTrackGeometry(sampler, width, bankHeight, 360, 6);
    const innerCurbGeo = createCurbsGeometry(sampler, -(width / 2 + 0.55), 1.25, width, bankHeight, 240);
    const outerCurbGeo = createCurbsGeometry(sampler, width / 2 + 0.55, 1.25, width, bankHeight, 240);

    const outerOffset = width / 2 + 2.2;
    const outerWallGeo = createOuterRetainingWallGeometry(sampler, outerOffset, 1.85, 1.45, width, bankHeight, 320);
    const innerWallGeo = createWallGeometry(
      sampler,
      -width / 2 - 1.2,
      1.55,
      0.85,
      width,
      bankHeight,
      -0.35,
      240,
      sampler.straightLength,
      sampler.totalLength,
    );

    const bowlGeo = createBowlGeometry(BOWL.radius, 28, 72);
    const pipeRadius = 26;
    const pipeLen = 130;
    const pipeGeo = createHalfpipeGeometry(pipeLen, pipeRadius, 52);

    const rampSpecs = [
      { x: -185, z: 125, width: 10, length: 18, height: 4, rotation: 0, mat: mats.concrete },
      { x: -150, z: 125, width: 10, length: 18, height: 4, rotation: Math.PI, mat: mats.concrete },
      { x: -85, z: 125, width: 16, length: 28, height: 9, rotation: 0, mat: mats.concreteDark },
    ].map((r) => ({ ...r, geo: createWedgeGeometry(r.width, r.length, r.height) }));

    const bumpGeo = createBumpGeometry(16, 3, 0.55, 12);

    // Ground & Infield Pad shapes (with circular cutout around the 44m Bowl so you can drop straight in!)
    const groundShape = new THREE.Shape();
    groundShape.absarc(0, 0, 4200, 0, Math.PI * 2, false);
    groundShape.holes.push(circleHole(BOWL.x, BOWL.z, BOWL.radius - 0.15));
    const groundGeo = horizontalShapeGeometry(groundShape, 96);

    const padShape = new THREE.Shape();
    const halfW = PAD.width / 2;
    const lowY = -(PAD.centerZ + PAD.depth / 2);
    const highY = -(PAD.centerZ - PAD.depth / 2);
    padShape.moveTo(-halfW, lowY);
    padShape.lineTo(halfW, lowY);
    padShape.lineTo(halfW, highY);
    padShape.lineTo(-halfW, highY);
    padShape.closePath();
    padShape.holes.push(circleHole(BOWL.x, BOWL.z, BOWL.radius - 0.05));
    const padGeo = horizontalShapeGeometry(padShape, 48);

    // 2. Pure Visual Ribbons, Signs, Catchfence, Globe Cage, Bleachers, Mountains, Sky
    const visualGroup = new THREE.Group();
    visualGroup.name = "SpeedwayVisuals";

    // Lane lines & Start/Finish checkerboard (multi-strip so it hugs the parabolic crown cleanly)
    [-1, 1].forEach((side) => {
      const lineGeo = createRibbonGeometry(sampler, side * (width / 2 - 1.1), 0.34, width, bankHeight, 0.035, 560);
      const lineMesh = new THREE.Mesh(lineGeo, mats.whitePaint);
      lineMesh.receiveShadow = true;
      visualGroup.add(lineMesh);
    });

    const startDist = straightHalf; // x = 0 on the frontstretch!
    const checkerGeo = createRibbonGeometry(
      sampler,
      0,
      width - 2.2,
      width,
      bankHeight,
      0.04,
      6,
      startDist - 1.8,
      startDist + 1.8,
      10,
    );
    const checkerMesh = new THREE.Mesh(checkerGeo, mats.checker);
    checkerMesh.receiveShadow = true;
    visualGroup.add(checkerMesh);

    // Catchfence & poles atop outer SAFER wall
    const fenceGeo = createWallGeometry(sampler, outerOffset, 3.2, 0.04, width, bankHeight, 1.85, 480);
    const fenceMesh = new THREE.Mesh(fenceGeo, mats.fence);
    fenceMesh.renderOrder = 2;
    visualGroup.add(fenceMesh);

    const poleCount = 120;
    const fencePoles = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.09, 0.12, 3.4, 6), mats.darkMetal, poleCount);
    const dummy = new THREE.Object3D();
    for (let i = 0; i < poleCount; i += 1) {
      const cur = sampler.sample((i / poleCount) * sampler.totalLength);
      const pt = cur.point.clone().addScaledVector(cur.normal, outerOffset);
      pt.y = bankedHeight(cur, width / 2, width, bankHeight, 3.55);
      dummy.position.copy(pt);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      fencePoles.setMatrixAt(i, dummy.matrix);
    }
    visualGroup.add(fencePoles);

    // Track wall signs
    const signLabels = ["MILE HIGH", "TEST GROUND", "TURN 01", "5280 MOTOR CLUB", "TURN 03", "KOLMOGOROV // KHR"];
    signLabels.forEach((label, idx) => {
      const dist = ((idx + 0.45) / signLabels.length) * sampler.totalLength;
      const cur = sampler.sample(dist);
      const sMat = new THREE.MeshStandardMaterial({
        map: createLabelTexture(label, {
          background: idx % 2 ? "#e6e4d7" : "#1e7378",
          color: idx % 2 ? "#20373c" : "#f0eedf",
          accent: idx % 2 ? "#d55340" : "#efb942",
        }),
        roughness: 0.8,
        side: THREE.DoubleSide,
      });
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(15, 1.65), sMat);
      sign.position.copy(cur.point).addScaledVector(cur.normal, width / 2 + 1.42);
      sign.position.y = bankedHeight(cur, width / 2, width, bankHeight, 0.95);
      sign.lookAt(sign.position.clone().addScaledVector(cur.normal, -1));
      visualGroup.add(sign);
    });

    // Start/Finish Gantry at x = 0, z = TRACK_RADIUS (clears the gentle 2.2-deg frontstretch easily!)
    const gantry = new THREE.Group();
    const colGeo = new THREE.BoxGeometry(0.85, GANTRY_CLEAR_H * 2, 0.85);
    [-1, 1].forEach((side) => {
      const col = new THREE.Mesh(colGeo, mats.darkMetal);
      col.position.set(0, GANTRY_CLEAR_H, radius + side * (width / 2 + 2.6));
      col.castShadow = true;
      gantry.add(col);
    });
    const beam = new THREE.Mesh(new THREE.BoxGeometry(0.85, 1.2, width + 6), mats.darkMetal);
    beam.position.set(0, GANTRY_CLEAR_H * 2, radius);
    beam.castShadow = true;
    gantry.add(beam);
    const gantrySignMat = new THREE.MeshStandardMaterial({
      map: createLabelTexture("MILE HIGH // TEST GROUND", {
        background: "#17383e",
        color: "#f0eedf",
        accent: "#e7ad3c",
        fontSize: 42,
      }),
      roughness: 0.7,
      side: THREE.DoubleSide,
    });
    [-0.5, 0.5].forEach((sx, si) => {
      const gSign = new THREE.Mesh(new THREE.PlaneGeometry(20, 2.4), gantrySignMat);
      gSign.rotation.y = si === 0 ? -Math.PI / 2 : Math.PI / 2;
      gSign.position.set(sx, GANTRY_CLEAR_H * 2, radius);
      gantry.add(gSign);
    });
    visualGroup.add(gantry);

    // Pit Lane asphalt, 24 Pit Garages, and Grandstand Bleachers
    const innerEdge = radius - width / 2; // 321 m
    const pitZ = innerEdge - 12; // 309 m
    const pitLength = (straightHalf - 9) * 2;
    const pitPlane = new THREE.Mesh(new THREE.PlaneGeometry(pitLength, 24), mats.asphaltDecal);
    pitPlane.rotation.x = -Math.PI / 2;
    pitPlane.position.set(0, 0.14, innerEdge - 11);
    pitPlane.receiveShadow = true;
    visualGroup.add(pitPlane);

    const stripeGeo = new THREE.PlaneGeometry(0.22, 8.5);
    for (let i = 0; i < 25; i += 1) {
      const st = new THREE.Mesh(stripeGeo, mats.whitePaint);
      st.rotation.x = -Math.PI / 2;
      st.position.set((i - 12) * 16, 0.16, pitZ);
      visualGroup.add(st);
    }

    const doorColors = [0x367c82, 0xc95542, 0xd7a843, 0x61787b];
    const unitWidth = 15.4;
    for (let i = 0; i < 24; i += 1) {
      const gx = (i - 11.5) * 16;
      const shell = new THREE.Mesh(new THREE.BoxGeometry(unitWidth, 5.4, 10), mats.concrete);
      shell.position.set(gx, 2.7, pitZ - 16);
      shell.castShadow = true;
      shell.receiveShadow = true;
      const roof = new THREE.Mesh(new THREE.BoxGeometry(unitWidth + 0.7, 0.35, 11.4), mats.darkMetal);
      roof.position.set(gx, 5.55, pitZ - 15.7);
      const dMat = new THREE.MeshStandardMaterial({ color: doorColors[i % doorColors.length]!, roughness: 0.8, metalness: 0.08 });
      const door = new THREE.Mesh(new THREE.BoxGeometry(9.2, 3.8, 0.16), dMat);
      door.position.set(gx, 2.0, pitZ - 10.92);
      const numMat = new THREE.MeshStandardMaterial({
        map: createLabelTexture(`PIT ${String(i + 1).padStart(2, "0")}`, { width: 256, height: 64, fontSize: 34, background: "#e8e6d9" }),
        roughness: 0.8,
      });
      const num = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 1.05), numMat);
      num.position.set(gx, 4.65, pitZ - 10.81);
      visualGroup.add(shell, roof, door, num);
    }

    // Grandstand bleachers along frontstretch + grounded steel support columns
    const standWidth = straightHalf * 1.35;
    const standBaseZ = radius + 27;
    const standRows = 10;
    const standGroup = new THREE.Group();
    standGroup.position.y = 8.6;
    const aisle = 5;
    const secW = (standWidth - aisle) / 2;
    for (let row = 0; row < standRows; row += 1) {
      const ry = 0.42 + row * 0.88;
      const rz = standBaseZ + row * 2.85;
      [-1, 1].forEach((side) => {
        const tier = new THREE.Mesh(new THREE.BoxGeometry(secW, 0.85, 3.1), mats.concreteDark);
        tier.position.set((side * (aisle + secW)) / 2, ry, rz);
        standGroup.add(tier);
      });
    }
    const stiltH = 9.0;
    const stiltGeo = new THREE.BoxGeometry(0.75, stiltH, 0.75);
    const beamGeo = new THREE.BoxGeometry(0.5, 0.5, standRows * 2.85 + 2);
    for (let idx = 0; idx < 9; idx += 1) {
      const sx = (idx - 4) * (standWidth / 8.5);
      for (const sz of [standBaseZ + 1.5, standBaseZ + (standRows - 1) * 2.85]) {
        const col = new THREE.Mesh(stiltGeo, mats.darkMetal);
        col.position.set(sx, -stiltH / 2, sz);
        standGroup.add(col);
      }
      const girder = new THREE.Mesh(beamGeo, mats.darkMetal);
      girder.position.set(sx, -0.25, standBaseZ + ((standRows - 1) * 2.85) / 2);
      standGroup.add(girder);
    }
    visualGroup.add(standGroup);

    // Globe Cage over the 44m Bowl + Skidpad + Ground Labels
    const cageRadius = BOWL.radius + 0.55;
    const ribs: THREE.BufferGeometry[] = [];
    for (let rib = 0; rib < 20; rib += 1) {
      const lon = (rib / 20) * Math.PI * 2;
      const pts: THREE.Vector3[] = [];
      for (let step = 0; step <= 24; step += 1) {
        const lat = (step / 24) * (Math.PI / 2);
        pts.push(
          new THREE.Vector3(
            BOWL.x + Math.cos(lon) * Math.cos(lat) * cageRadius,
            0.2 + Math.sin(lat) * cageRadius,
            BOWL.z + Math.sin(lon) * Math.cos(lat) * cageRadius,
          ),
        );
      }
      ribs.push(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 24, 0.18, 6, false));
    }
    for (let ring = 0; ring < 5; ring += 1) {
      const lat = (ring / 4) * Math.PI * 0.47;
      const rRad = Math.cos(lat) * cageRadius;
      const tGeo = new THREE.TorusGeometry(rRad, 0.16, 6, 64);
      tGeo.rotateX(Math.PI / 2);
      tGeo.translate(BOWL.x, 0.2 + Math.sin(lat) * cageRadius, BOWL.z);
      ribs.push(tGeo);
    }
    const mergedCage = mergeGeometries(ribs);
    ribs.forEach((g) => g.dispose());
    visualGroup.add(new THREE.Mesh(mergedCage, mats.darkMetal));

    const bowlRim = new THREE.Mesh(new THREE.TorusGeometry(BOWL.radius + 0.12, 0.42, 8, 80), mats.tealPaint);
    bowlRim.rotation.x = Math.PI / 2;
    bowlRim.position.set(BOWL.x, 0.18, BOWL.z);
    visualGroup.add(bowlRim);

    // Skidpad at (140, 65)
    const skidDisc = new THREE.Mesh(new THREE.CircleGeometry(58, 72), mats.asphaltDecal);
    skidDisc.rotation.x = -Math.PI / 2;
    skidDisc.position.set(140, 0.15, 65);
    visualGroup.add(skidDisc);
    [24, 51].forEach((rr) => {
      const ring = new THREE.Mesh(new THREE.RingGeometry(rr, rr + 0.45, 72), mats.whitePaint);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(140, 0.18, 65);
      visualGroup.add(ring);
    });

    const addGroundLabel = (txt: string, lx: number, lz: number, lw = 28) => {
      const lm = new THREE.MeshStandardMaterial({
        map: createLabelTexture(txt, { background: "#969e99", color: "#e9e7da", accent: "#d7a843", fontSize: 44 }),
        roughness: 0.92,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -3,
      });
      const pl = new THREE.Mesh(new THREE.PlaneGeometry(lw, 5), lm);
      pl.rotation.x = -Math.PI / 2;
      pl.position.set(lx, 0.18, lz);
      visualGroup.add(pl);
    };
    addGroundLabel("PIT LANE  //  40", 0, pitZ, 26);
    addGroundLabel("BOWL / 01", -125, -20, 26);
    addGroundLabel("HALF PIPE / 02", 65, -20, 30);
    addGroundLabel("SKIDPAD / 03", 140, 132, 28);
    addGroundLabel("SLALOM", -35, 5, 20);
    addGroundLabel("BUMP STRIP", -35, 76, 24);

    // Sky shader dome + Distant Mile High Mountain Range + Light Poles
    const skyMat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        zenith: { value: new THREE.Color(0x5f8fa8) },
        horizon: { value: new THREE.Color(0xc2d1c8) },
        lower: { value: new THREE.Color(0xb7b99f) },
        sunDirection: { value: new THREE.Vector3(-0.55, 0.72, 0.42).normalize() },
      },
      vertexShader: `
        varying vec3 vDirection;
        void main() {
          vec4 world = modelMatrix * vec4(position, 1.0);
          vDirection = normalize(world.xyz - cameraPosition);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 zenith;
        uniform vec3 horizon;
        uniform vec3 lower;
        uniform vec3 sunDirection;
        varying vec3 vDirection;
        void main() {
          float h = normalize(vDirection).y;
          float skyMix = pow(clamp(h, 0.0, 1.0), 0.58);
          vec3 color = mix(horizon, zenith, skyMix);
          color = mix(lower, color, smoothstep(-0.12, 0.025, h));
          float sunDot = max(dot(normalize(vDirection), sunDirection), 0.0);
          color += vec3(1.0, 0.75, 0.43) * pow(sunDot, 420.0) * 2.2;
          color += vec3(1.0, 0.74, 0.48) * pow(sunDot, 36.0) * 0.18;
          color += vec3(1.0, 0.82, 0.62) * pow(sunDot, 6.0) * 0.055;
          gl_FragColor = vec4(color, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    const skyDome = new THREE.Mesh(new THREE.SphereGeometry(5500, 32, 18), skyMat);
    skyDome.frustumCulled = false;
    skyDome.name = "logo"; // Excluded from camera ray collision in EcctrlWrapper
    visualGroup.add(skyDome);

    const mRng = mulberry32(80321);
    const mCount = 42;
    const mountains = new THREE.InstancedMesh(
      new THREE.ConeGeometry(1, 1, 5, 2),
      new THREE.MeshStandardMaterial({ color: 0x84958d, roughness: 1, flatShading: true }),
      mCount,
    );
    const mCol = new THREE.Color();
    for (let i = 0; i < mCount; i += 1) {
      const ang = (i / mCount) * Math.PI * 2 + (mRng() - 0.5) * 0.12;
      const dist = 2300 + mRng() * 900;
      const h = 180 + mRng() * 320;
      const w = 300 + mRng() * 300;
      dummy.position.set(Math.cos(ang) * dist, h / 2 - 15, Math.sin(ang) * dist);
      dummy.scale.set(w, h, w * (0.38 + mRng() * 0.28));
      dummy.rotation.set(0, mRng() * Math.PI, 0);
      dummy.updateMatrix();
      mountains.setMatrixAt(i, dummy.matrix);
      mCol.setHSL(0.39 + mRng() * 0.05, 0.08 + mRng() * 0.09, 0.46 + mRng() * 0.12);
      mountains.setColorAt(i, mCol);
    }
    visualGroup.add(mountains);

    visualGroup.traverse((o) => {
      o.userData.noCameraCollide = true;
    });

    return {
      mats,
      trackGeo,
      innerCurbGeo,
      outerCurbGeo,
      outerWallGeo,
      innerWallGeo,
      bowlGeo,
      pipeGeo,
      pipeLen,
      pipeRadius,
      rampSpecs,
      bumpGeo,
      groundGeo,
      padGeo,
      visualGroup,
      pitWallLen: pitLength * 0.66,
      pitWallZ: innerEdge - 1.1,
      pitZ,
    };
  }, []);

  return (
    <group {...props} dispose={null}>
      {/* Visual props, gantry, bleachers, sky, mountains */}
      <primitive object={built.visualGroup} />

      {/* 1. Banked Speedway Asphalt + SAFER Retaining Walls (localized BVH-friendly Trimesh) */}
      <RigidBody type="fixed" colliders="trimesh" friction={1.0}>
        <mesh receiveShadow geometry={built.trackGeo} material={built.mats.asphalt} userData={{ noCameraCollide: true }} />
        <mesh castShadow receiveShadow geometry={built.outerWallGeo} material={built.mats.concrete} userData={{ noCameraCollide: true }} />
        <mesh castShadow receiveShadow geometry={built.innerWallGeo} material={built.mats.concrete} userData={{ noCameraCollide: true }} />
      </RigidBody>
      {/* Curbs are flush visual decals (5 cm) so ShapeCastWheel doesn't double-test overlapping curb + track trimeshes */}
      <mesh receiveShadow geometry={built.innerCurbGeo} material={built.mats.curb} userData={{ noCameraCollide: true }} />
      <mesh receiveShadow geometry={built.outerCurbGeo} material={built.mats.curb} userData={{ noCameraCollide: true }} />

      {/* 2. Ground & Infield Pad: visual ShapeGeometry meshes + 4 analytic CuboidColliders framing the 44m Bowl cutout
             (avoids 4.2 km Earcut sliver-fan triangles blowing up Rapier's narrowphase ShapeCast BVH!) */}
      <mesh receiveShadow geometry={built.groundGeo} material={built.mats.ground} position={[0, -0.02, 0]} userData={{ noCameraCollide: true }} />
      <mesh receiveShadow geometry={built.padGeo} material={built.mats.pad} position={[0, 0.12, 0]} userData={{ noCameraCollide: true }} />
      <RigidBody type="fixed" colliders={false} friction={0.95}>
        {/* East of Bowl (x > -81): covers entire speedway infield, pit lane, halfpipe, skidpad, ramps */}
        <CuboidCollider args={[1200, 1.0, 1200]} position={[1119, -0.88, 0]} />
        {/* West of Bowl (x < -169) */}
        <CuboidCollider args={[1000, 1.0, 1200]} position={[-1169, -0.88, 0]} />
        {/* North of Bowl (-169 <= x <= -81, z > -31) */}
        <CuboidCollider args={[44, 1.0, 620]} position={[-125, -0.88, 589]} />
        {/* South of Bowl (-169 <= x <= -81, z < -119) */}
        <CuboidCollider args={[44, 1.0, 620]} position={[-125, -0.88, -739]} />
      </RigidBody>

      {/* 3. Pit Wall & 24 Pit Garage Colliders */}
      <RigidBody type="fixed" colliders={false}>
        <CuboidCollider args={[built.pitWallLen / 2, 0.58, 0.38]} position={[0, 0.65, built.pitWallZ]} />
        <mesh castShadow receiveShadow position={[0, 0.65, built.pitWallZ]} material={built.mats.concrete}>
          <boxGeometry args={[built.pitWallLen, 1.16, 0.76]} />
        </mesh>
        {/* Continuous collider behind the 24 Pit Garages */}
        <CuboidCollider args={[192, 2.8, 5.2]} position={[0, 2.8, built.pitZ - 16]} />
      </RigidBody>

      {/* 4. Infield Stunt Park: 44m Bowl, 130m Halfpipe, 3 Jump Ramps, and 9 Bump Strips */}
      <RigidBody type="fixed" colliders="trimesh" friction={0.95}>
        <mesh receiveShadow geometry={built.bowlGeo} material={built.mats.bowlSurface} position={[BOWL.x, 0.12, BOWL.z]} userData={{ noCameraCollide: true }} />
        <mesh receiveShadow geometry={built.pipeGeo} material={built.mats.pipeSurface} position={[65, 0.12, -75]} userData={{ noCameraCollide: true }} />
        {built.rampSpecs.map((r, idx) => (
          <mesh
            key={`ramp-${idx}`}
            castShadow
            receiveShadow
            geometry={r.geo}
            material={r.mat}
            position={[r.x, 0.12, r.z]}
            rotation={[0, r.rotation, 0]}
          />
        ))}
        {Array.from({ length: 9 }, (_, idx) => (
          <mesh
            key={`bump-${idx}`}
            castShadow
            receiveShadow
            geometry={built.bumpGeo}
            material={idx % 2 ? built.mats.darkMetal : built.mats.yellowPaint}
            position={[-80 + idx * 6, 0.12, 95]}
          />
        ))}
      </RigidBody>
    </group>
  );
}
