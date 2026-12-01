// ==========================================================
// Prétraitement audio léger (100 % JavaScript, temps négligeable).
//
// Améliore l'écoute des voix sans jamais dénaturer les fichiers :
//   1. filtre passe-haut (80 Hz) : supprime les chocs de table, jets de
//      dés, souffle de ventilateur et ronflement secteur ;
//   2. normalisation douce : remonte les voix faibles/éloignées sans
//      amplifier le silence pur, tout en écrêtant en douceur les rires/cris ;
//   3. atténuation d'écho croisé (Mode JDR) : réduit la fuite du casque
//      dans le micro quand seuls les autres joueurs parlent.
// ==========================================================

const FREQUENCE_DEFAUT = 16000;
const TRANCHE_S = 0.05; // fenêtres de 50 ms (800 échantillons à 16 kHz)

/**
 * Filtre passe-haut du 1er ordre (coupe les graves en dessous de coupureHz).
 * @param {Float32Array} echantillons
 * @param {number} [frequence=16000]
 * @param {number} [coupureHz=80]
 * @returns {Float32Array}
 */
export function filtrerPasseHaut(echantillons, frequence = FREQUENCE_DEFAUT, coupureHz = 80) {
  const sortie = new Float32Array(echantillons.length);
  if (echantillons.length === 0) return sortie;

  const rc = 1 / (2 * Math.PI * coupureHz);
  const dt = 1 / frequence;
  const alpha = rc / (rc + dt);

  sortie[0] = echantillons[0];
  for (let i = 1; i < echantillons.length; i++) {
    sortie[i] = alpha * (sortie[i - 1] + echantillons[i] - echantillons[i - 1]);
  }
  return sortie;
}

/**
 * Normalise le volume à partir des seules tranches de parole active,
 * puis applique un limiteur doux pour contenir les pics (rires, dés, cris).
 * @param {Float32Array} echantillons
 * @param {object} [options]
 * @returns {Float32Array}
 */
export function normaliserVolume(
  echantillons,
  { rmsCible = 0.08, gainMax = 6, seuilActif = 0.003, frequence = FREQUENCE_DEFAUT } = {}
) {
  const sortie = new Float32Array(echantillons.length);
  if (echantillons.length === 0) return sortie;

  const tailleTranche = Math.max(1, Math.round(TRANCHE_S * frequence));
  let sommeCarresActifs = 0;
  let nbEchantillonsActifs = 0;

  for (let debut = 0; debut < echantillons.length; debut += tailleTranche) {
    const fin = Math.min(echantillons.length, debut + tailleTranche);
    let somme = 0;
    for (let i = debut; i < fin; i++) somme += echantillons[i] * echantillons[i];
    const n = fin - debut;
    const rms = Math.sqrt(somme / n);
    if (rms >= seuilActif) {
      sommeCarresActifs += somme;
      nbEchantillonsActifs += n;
    }
  }

  if (nbEchantillonsActifs === 0) {
    sortie.set(echantillons);
    return sortie;
  }

  const rmsActif = Math.sqrt(sommeCarresActifs / nbEchantillonsActifs);
  if (rmsActif < 0.0005) {
    sortie.set(echantillons);
    return sortie;
  }

  const gain = Math.max(0.5, Math.min(gainMax, rmsCible / rmsActif));
  for (let i = 0; i < echantillons.length; i++) {
    const v = echantillons[i] * gain;
    const abs = Math.abs(v);
    if (abs <= 0.85) {
      sortie[i] = v;
    } else {
      // Compression douce au-delà de 0,85 (évite l'écrêtage numérique dur)
      sortie[i] = Math.sign(v) * (0.85 + 0.12 * Math.tanh((abs - 0.85) / 0.25));
    }
  }
  return sortie;
}

/**
 * Chaîne complète de prétraitement pour Whisper et la diarisation.
 * @param {Float32Array} echantillons
 * @param {number} [frequence=16000]
 * @returns {Float32Array}
 */
export function pretraiterAudio(echantillons, frequence = FREQUENCE_DEFAUT) {
  return normaliserVolume(filtrerPasseHaut(echantillons, frequence, 80), { frequence });
}

/**
 * Mode JDR : atténue la piste « micro » lorsque la piste « autres » parle fort
 * et que le micro ne capte qu'un faible résidu (repisse du casque).
 * @param {Float32Array} micro
 * @param {Float32Array} autres
 * @param {number} [frequence=16000]
 * @returns {Float32Array}
 */
export function attenuerEchoCroise(micro, autres, frequence = FREQUENCE_DEFAUT) {
  const sortie = new Float32Array(micro.length);
  if (micro.length === 0) return sortie;

  const tailleTranche = Math.max(1, Math.round(TRANCHE_S * frequence));
  const nTotal = Math.min(micro.length, autres.length);
  const fondu = Math.min(80, Math.floor(tailleTranche / 4));

  // Copie ce qui dépasse éventuellement de « autres »
  if (micro.length > nTotal) sortie.set(micro.subarray(nTotal), nTotal);

  let gainPrecedent = 1;
  for (let debut = 0; debut < nTotal; debut += tailleTranche) {
    const fin = Math.min(nTotal, debut + tailleTranche);
    let sM = 0;
    let sA = 0;
    for (let i = debut; i < fin; i++) {
      sM += micro[i] * micro[i];
      sA += autres[i] * autres[i];
    }
    const n = fin - debut;
    const rmsM = Math.sqrt(sM / n);
    const rmsA = Math.sqrt(sA / n);

    const estEcho = rmsA > 0.03 && rmsM < rmsA * 0.12 && rmsM < 0.015;
    const gainCible = estEcho ? 0.15 : 1;

    for (let i = debut; i < fin; i++) {
      const k = i - debut;
      const g =
        k < fondu && gainPrecedent !== gainCible
          ? gainPrecedent + ((gainCible - gainPrecedent) * k) / fondu
          : gainCible;
      sortie[i] = micro[i] * g;
    }
    gainPrecedent = gainCible;
  }
  return sortie;
}
