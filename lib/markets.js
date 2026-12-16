// Market boards: reduce a parsed BetExplorer odds board to the lines, the best
// price per column and the consensus average that a stored record keeps.

/** Decimal odds that are actually usable; anything else is skipped. */
function priceOf(odd) {
  const value = Number(odd?.value);
  return Number.isFinite(value) && value > 1 ? value : null;
}

/** Column index for a side label ('1', 'X', '2', 'Over', 'Yes', ...). */
function columnIndex(columns, side) {
  const wanted = String(side ?? '').trim().toLowerCase();
  const found = (columns || []).findIndex((column) => String(column ?? '').trim().toLowerCase() === wanted);
  if (found >= 0) return found;
  const fallback = { '1': 0, x: 1, '2': 2 }[wanted];
  return fallback === undefined ? -1 : fallback;
}

/**
 * One board per market: `{ label, columns, totalRows, lines }`, where every line
 * carries its bookmaker count, the best price per column and the average price.
 */
export function summarizeMarket(board) {
  if (!board || !Array.isArray(board.lines) || !board.lines.length) return null;
  const columns = Array.isArray(board.columns) ? board.columns.slice() : [];
  const lines = board.lines.map((line) => {
    const entries = Array.isArray(line.rows) ? line.rows : [];
    const best = [];
    const average = [];
    for (let i = 0; i < columns.length; i += 1) {
      let top = null;
      let sum = 0;
      let count = 0;
      for (const entry of entries) {
        const value = priceOf(entry?.odds?.[i]);
        if (value === null) continue;
        sum += value;
        count += 1;
        if (!top || value > top.value) top = { value, bookmaker: entry.bookmaker || null };
      }
      best.push(top);
      average.push(count ? sum / count : null);
    }
    return {
      line: line.line === undefined ? null : line.line,
      bookmakers: entries.length,
      best,
      average,
    };
  });
  return {
    label: board.label || null,
    columns,
    totalRows: Number(board.totalRows) || 0,
    lines,
  };
}

/** The best price for one side of a summarized board, or null when unpriced. */
export function bestPriceOf(board, side) {
  if (!board || !Array.isArray(board.lines) || !board.lines.length) return null;
  const index = columnIndex(board.columns, side);
  if (index < 0) return null;
  let top = null;
  for (const line of board.lines) {
    const odd = line.best?.[index];
    const value = priceOf(odd);
    if (value === null) continue;
    if (!top || value > top.value) top = { value, bookmaker: odd.bookmaker || null };
  }
  return top;
}

/**
 * One match's over/under and both-teams-to-score prices.
 *
 * Read from the boards the scraper stored with the record (`ouLines` for Over,
 * `btsLines` for Yes), and from the full boards when the record kept them. The
 * prices are the best available for the main line, which is the price a pick is
 * actually offered at, not an average across books.
 */
export function goalPricesOf(record) {
  const overLines = Array.isArray(record?.ouLines) && record.ouLines.length
    ? record.ouLines
    : lineTable(record?.markets?.ou, 'Over');
  const btsLines = Array.isArray(record?.btsLines) && record.btsLines.length
    ? record.btsLines
    : lineTable(record?.markets?.bts, 'Yes');
  // A stored line keeps the best price as `price` in the older boards and as
  // `best` in the reduced ones; both are the same number.
  const asPrice = (value) => {
    const raw = value && typeof value === 'object' ? value.value : value;
    const number = Number(raw);
    return Number.isFinite(number) && number > 1 ? number : null;
  };
  const at = (line) => {
    const row = overLines.find((entry) => Number(entry?.line) === line);
    return row ? asPrice(row.price ?? row.best) : null;
  };
  // The BTTS board is one line: the Yes price is the row without a handicap.
  const btsRow = btsLines.find((entry) => entry?.line === null || entry?.line === undefined) || btsLines[0];
  const bts = btsRow ? asPrice(btsRow.price ?? btsRow.best) : null;
  return {
    over15: at(1.5),
    over25: at(2.5),
    over35: at(3.5),
    btts: bts,
  };
}

/** Line-by-line prices for one side ('Over' on O/U, 'Yes' on BTTS). */
export function lineTable(board, side) {
  if (!board || !Array.isArray(board.lines) || !board.lines.length) return [];
  const index = columnIndex(board.columns, side);
  if (index < 0) return [];
  return board.lines
    .map((line) => {
      const value = priceOf(line.best?.[index]);
      if (value === null) return null;
      return { line: line.line === undefined ? null : line.line, price: value };
    })
    .filter(Boolean);
}
