import { filterCube, indexCube } from '../analytics/aggregate.js';
import { calculateDimensionSeries } from '../analytics/dimensions.js';

/**
 * The Overview's provider chart stays daily even when the headline chart
 * is switched to weeks or months. The daily keys also retain idle days.
 *
 * @param {Parameters<typeof indexCube>[0]} cube
 * @param {ReturnType<typeof import('../analytics/index.js').computeView>} view
 * @param {'tokens'|'requests'|'cost'} metric
 */
export function providerDailySeries(cube, view, metric) {
  const ix = indexCube(cube);
  const rows = filterCube(ix, { ...view.filters, from: view.range.from, to: view.range.to });
  return calculateDimensionSeries(rows, ix, 'p', view.daily.map((day) => day.key), { topN: 6, metric });
}
