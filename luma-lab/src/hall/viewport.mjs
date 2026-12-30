import { DEFAULT_CAMERA_3D, DEFAULT_HALL, TOP_CAMERA, project3D, stageViewBox3D } from "../model.mjs";

// Fixture x/y are normalized to the room's width and depth.
const ROOM_TOLERANCE = 0.1;
const ROOM_PADDING = 14;
const FIXTURE_PADDING = 23 + ROOM_PADDING;
const FIXTURE_LABEL_PADDING = 31 + ROOM_PADDING;
const VIEWPORT_MARGIN = 34;

export function hallViewportBounds(hall = DEFAULT_HALL, fixtures = [], top = false, includeOutliers = false) {
  const [left, upper] = project3D(0, 0, 0, TOP_CAMERA, hall);
  const [right, lower] = project3D(1, 1, 0, TOP_CAMERA, hall);
  const centerX = (left + right) / 2;
  const centerY = (upper + lower) / 2;
  let halfWidth = (right - left) / 2 + ROOM_PADDING;
  let halfHeight = (lower - upper) / 2 + ROOM_PADDING;
  const outliers = [];

  for (const fixture of fixtures) {
    const { id, x: fixtureX, y: fixtureY } = fixture;
    if (!Number.isFinite(fixtureX) || !Number.isFinite(fixtureY)) continue;
    const isOutlier =
      fixtureX < -ROOM_TOLERANCE || fixtureX > 1 + ROOM_TOLERANCE ||
      fixtureY < -ROOM_TOLERANCE || fixtureY > 1 + ROOM_TOLERANCE;
    if (isOutlier) {
      outliers.push({ id, x: fixtureX, y: fixtureY });
      if (!includeOutliers) continue;
    }
    // The existing 3D envelope stays constant throughout an orbit.
    if (!top) continue;

    const [sx, sy] = project3D(fixtureX, fixtureY, 0, TOP_CAMERA, hall);
    // Include the symbol and ID while extending equally on both sides of the room.
    halfWidth = Math.max(halfWidth, Math.abs(sx - centerX) + FIXTURE_PADDING);
    halfHeight = Math.max(halfHeight, centerY - sy + FIXTURE_PADDING, sy - centerY + FIXTURE_LABEL_PADDING);
  }

  return {
    bounds: top
      ? [centerX - halfWidth, centerY - halfHeight, halfWidth * 2, halfHeight * 2]
      : stageViewBox3D(hall, DEFAULT_CAMERA_3D).split(" ").map(Number),
    outliers,
  };
}

export function fitHallViewBox(bounds, width, height) {
  if (width <= 40 || height <= 40) return bounds;
  const [x, y, baseWidth, baseHeight] = bounds;
  const scale = Math.min((width - VIEWPORT_MARGIN) / baseWidth, (height - VIEWPORT_MARGIN) / baseHeight);
  const fittedWidth = width / scale;
  const fittedHeight = height / scale;
  return [
    x + (baseWidth - fittedWidth) / 2,
    y + (baseHeight - fittedHeight) / 2,
    fittedWidth,
    fittedHeight,
  ];
}
