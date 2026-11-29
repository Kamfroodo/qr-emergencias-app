// Número + palabra en singular o plural: countLabel(1, 'alergia', 'alergias') → "1 alergia".
// Valores ausentes o no numéricos cuentan como 0.
function countLabel(count, singular, plural) {
  const n = Number(count);
  const value = Number.isFinite(n) ? n : 0;
  return `${value} ${value === 1 ? singular : plural}`;
}

module.exports = countLabel;
