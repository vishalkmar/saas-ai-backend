import { escapeXml, NS, XML_HEADER } from './xml.js';

/**
 * A native DrawingML chart, shared by the Excel and PowerPoint writers.
 *
 * Native rather than a picture of a chart: the customer can restyle it, change
 * its type, or read a value off it by hovering — which is what somebody
 * building their own deck out of this one will want to do. It references real
 * cells (on the workbook's Data sheet, or on the small workbook embedded in
 * the deck) and carries a cache of their values, so it draws correctly before
 * anything recalculates.
 */

export const SERIES_COLOURS = ['4F46E5', '0EA5E9', 'F59E0B'];

/**
 * @param {object} params
 * @param {'bar'|'line'} params.type
 * @param {string} params.title
 * @param {string} params.sheet                   sheet the references point at
 * @param {string[]} params.categories            formatted labels, one per point
 * @param {string} params.categoryRange           e.g. `$A$2:$A$13`
 * @param {Array<{ name: string, nameRef: string, values: number[], range: string }>} params.series
 * @param {string} [params.externalDataRelId]     set when a workbook is embedded (PowerPoint)
 */
export function chartXml({ type, title, sheet, categories, categoryRange, series, externalDataRelId }) {
  const ref = (range) => `${quoteSheet(sheet)}!${range}`;

  const categoryCache = `<c:ptCount val="${categories.length}"/>${categories
    .map((label, i) => `<c:pt idx="${i}"><c:v>${escapeXml(label)}</c:v></c:pt>`)
    .join('')}`;

  const seriesXml = series
    .map((s, i) => {
      const colour = SERIES_COLOURS[i % SERIES_COLOURS.length];
      const values = `<c:formatCode>General</c:formatCode><c:ptCount val="${s.values.length}"/>${s.values
        .map((v, idx) => (typeof v === 'number' ? `<c:pt idx="${idx}"><c:v>${v}</c:v></c:pt>` : ''))
        .join('')}`;

      const name =
        `<c:tx><c:strRef><c:f>${ref(s.nameRef)}</c:f><c:strCache><c:ptCount val="1"/>` +
        `<c:pt idx="0"><c:v>${escapeXml(s.name)}</c:v></c:pt></c:strCache></c:strRef></c:tx>`;

      const cat = `<c:cat><c:strRef><c:f>${ref(categoryRange)}</c:f><c:strCache>${categoryCache}</c:strCache></c:strRef></c:cat>`;
      const val = `<c:val><c:numRef><c:f>${ref(s.range)}</c:f><c:numCache>${values}</c:numCache></c:numRef></c:val>`;

      // Element order inside <c:ser> is fixed by the schema and differs
      // between bar and line series. Excel rejects the file if it is wrong.
      if (type === 'line') {
        return (
          `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>${name}` +
          `<c:spPr><a:ln w="28575" cap="rnd"><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill><a:round/></a:ln></c:spPr>` +
          `<c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill></c:spPr></c:marker>` +
          `${cat}${val}<c:smooth val="0"/></c:ser>`
        );
      }

      return (
        `<c:ser><c:idx val="${i}"/><c:order val="${i}"/>${name}` +
        `<c:spPr><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill></c:spPr>` +
        `<c:invertIfNegative val="0"/>${cat}${val}</c:ser>`
      );
    })
    .join('');

  const plot =
    type === 'line'
      ? `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${seriesXml}<c:marker val="1"/>` +
        '<c:axId val="50010001"/><c:axId val="50010002"/></c:lineChart>'
      : `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>${seriesXml}` +
        '<c:gapWidth val="80"/><c:axId val="50010001"/><c:axId val="50010002"/></c:barChart>';

  const axisText =
    '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:srgbClr val="6B7280"/></a:solidFill></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>';
  const gridline =
    '<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="E5E7EB"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>';

  const axes =
    '<c:catAx><c:axId val="50010001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>' +
    '<c:axPos val="b"/><c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/>' +
    `<c:tickLblPos val="nextTo"/>${axisText}<c:crossAx val="50010002"/><c:crosses val="autoZero"/>` +
    '<c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>' +
    '<c:valAx><c:axId val="50010002"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/>' +
    `<c:axPos val="l"/>${gridline}<c:numFmt formatCode="General" sourceLinked="1"/><c:majorTickMark val="none"/>` +
    `<c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:spPr><a:ln><a:noFill/></a:ln></c:spPr>${axisText}` +
    '<c:crossAx val="50010001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/></c:valAx>';

  const titleXml =
    '<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1"/></a:pPr>' +
    `<a:r><a:rPr lang="en-US" sz="1200" b="1"/><a:t>${escapeXml(title)}</a:t></a:r></a:p></c:rich></c:tx>` +
    '<c:overlay val="0"/></c:title>';

  const legend = series.length > 1 ? '<c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>' : '';

  const external = externalDataRelId
    ? `<c:externalData r:id="${externalDataRelId}"><c:autoUpdate val="0"/></c:externalData>`
    : '';

  return (
    `${XML_HEADER}<c:chartSpace xmlns:c="${NS.c}" xmlns:a="${NS.a}" xmlns:r="${NS.r}">` +
    '<c:roundedCorners val="0"/>' +
    `<c:chart>${titleXml}<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}${axes}</c:plotArea>` +
    `${legend}<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>` +
    '<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln></c:spPr>' +
    `${external}</c:chartSpace>`
  );
}

/** A sheet name in a formula needs quotes once it has anything but letters and digits. */
function quoteSheet(name) {
  return /^[A-Za-z][A-Za-z0-9]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}
