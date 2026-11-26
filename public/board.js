(function () {
  'use strict';
  const colors = ['red', 'yellow', 'blue', 'green'];
  // Pixel centers on the 955 × 953 reference. The track rotates about (474,474),
  // not the center of the image (the outer margins are asymmetric).
  const turns = ['red', 'green', 'blue', 'yellow'];
  const quarter = [[323,825],[375,848],[425,848],[474,863],[524,848],[575,848],[626,825],
    [649,773],[649,723],[630,670],[670,630],[725,649],[774,649]];
  function rotate([x,y], n) {
    while (n-- > 0) [x,y] = [y,948-x];
    return [x,y];
  }
  const perimeter = turns.flatMap((_, n) => quarter.map(point => rotate(point,n)));
  const RING_END = 50, FINISH = 56, FLIGHT_START = 18, FLIGHT_END = 30;
  // Red starts at quarter[0]; keep the clockwise direction on the 52-cell ring.
  const route = perimeter.map((_, i) => perimeter[(52-i)%52]);
  const offsets = Object.fromEntries(turns.map((c,n) => [c,(52-13*n)%52]));
  const lanes = {}, pads = {}, hangars = {};
  turns.forEach((c,n) => {
    lanes[c] = [769,720,670,619,570,521].map(y => rotate([474,y],n));
    pads[c] = rotate([275,869],n);
    hangars[c] = [[99,748],[199,748],[99,848],[199,848]].map(p => rotate(p,n));
  });
  function progressCell(color, progress, planeIndex = 0) {
    if (progress === -1) return `hangar:${color}:${planeIndex}`;
    if (progress === 0) return `pad:${color}`;
    if (progress <= RING_END) return `ring:${(offsets[color]+progress-1)%52}`;
    return progress === FINISH ? `finished:${color}` : `lane:${color}:${progress-RING_END}`;
  }
  function ringColor(cell) {
    const index = Number(cell.slice('ring:'.length));
    // Each color's progress 2 is its first matching square; repeat every four.
    return colors.find(c => (index - offsets[c] - 1) % 4 === 0);
  }
  function cellCoordinate(id) {
    const [kind,key,index] = id.split(':');
    switch (kind) {
      case 'ring': return route[Number(key)];
      case 'pad': return pads[key];
      case 'hangar': return hangars[key][Number(index)];
      case 'lane': return lanes[key][Number(index)-1];
      case 'finished': return lanes[key][5];
    }
  }
  function moveResult(progress, dice, color, blockedCells = [], allowJump = true, path) {
    // The first entry is the origin; subsequent entries are actual visits.
    const visit = p => { if (path && path[path.length - 1] !== p) path.push(p); };
    visit(progress);
    if (!colors.includes(color)) throw new RangeError('未知飞机颜色');
    if (progress === -1 || progress === FINISH) {
      const end = progress === -1 && (dice === 5 || dice === 6) ? 0 : progress;
      visit(end); return { progress: end, bounced: false };
    }
    const blocked = new Set(blockedCells);
    function obstruction(from, next, remaining) {
      const cell = progressCell(color, next);
      if (!blocked.has(cell)) return null;
      let back = from;
      while (remaining-- > 0 && back > 0 && !blocked.has(progressCell(color, back - 1))) visit(--back);
      return { progress: back, bounced: true, blocker: cell };
    }
    let landing = progress + dice;
    for (let next = progress + 1; next <= Math.min(landing, FINISH); next++) {
      const hit = obstruction(next - 1, next, landing - next);
      if (hit) return hit;
      visit(next);
    }
    if (landing > FINISH) {
      landing = 2 * FINISH - landing;
      if (path) for (let p = FINISH - 1; p >= landing; p--) visit(p);
    }
    else if (allowJump && landing % 4 === 2 && landing + 4 <= RING_END) {
      if (landing !== FLIGHT_START) {
        const hit = obstruction(landing, landing + 4, 0);
        if (hit) return hit;
        landing += 4;
        visit(landing);
      }
      if (landing === FLIGHT_START) {
        const hit = obstruction(landing, FLIGHT_END, 0);
        if (hit) return hit;
        const opposite = turns[(turns.indexOf(color) + 2) % 4];
        const crossing = progressCell(opposite, RING_END + 3);
        if (blocked.has(crossing)) return { progress: landing, bounced: true, blocker: crossing };
        visit(FLIGHT_END);
        return { progress: FLIGHT_END, bounced: false, flightStart: progressCell(color, FLIGHT_START), crossing };
      }
    }
    return { progress: landing, bounced: false };
  }
  function move(progress, dice, color, blockedCells = []) { return moveResult(progress, dice, color, blockedCells).progress; }
  const api = { colors, offsets, route, lanes, pads, hangars, RING_END, FINISH, progressCell, ringColor, cellCoordinate, move, moveResult };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  globalThis.LudoBoard = api;
}());
