// ==========================================================
// Analyse des voix (dans le Web Worker).
//
// Pour chaque fenêtre de 10 secondes d'audio :
//   1. le modèle « pyannote » calcule, trame par trame (toutes les 17 ms),
//      les probabilités de parole de 3 voix « locales » A, B, C
//      (silence, une voix seule, ou deux voix à la fois) ;
//   2. pour chaque voix locale active, on extrait les passages les plus
//      propres où elle parle seule (avec marge autour des transitions),
//      et le modèle « WeSpeaker » en calcule l'empreinte vocale.
// Les voix locales de fenêtres différentes sont ensuite reliées entre elles
// par le regroupement des empreintes (voir regroupement.js) puis lissées
// sur les zones de chevauchement (voir chronologie.js).
// ==========================================================

import {
  env,
  Tensor,
  PyAnnoteModel,
  WeSpeakerResNetModel,
  WeSpeakerFeatureExtractor,
} from "../../vendor/transformers/transformers.min.js";

// Les modèles de voix sont hébergés avec l'application, dans le dossier « modeles/ »
const BASE_MODELES = new URL("../../modeles/", import.meta.url).href;
const MODELES_VOIX = {
  segmentation: "voix/pyannote-segmentation-3.0",
  empreinte: "voix/wespeaker-resnet34-LM",
};
const FICHIERS = ["config.json", "onnx/model.onnx"];

// Caractéristiques du modèle pyannote
export const FREQUENCE_VOIX = 16000;
export const PAS_TRAME = 270;          // échantillons entre deux trames (≈ 16,9 ms)
export const CHAMP_TRAME = 991;        // échantillons « vus » par une trame
// Classes de sortie : 0 = silence, 1 = A, 2 = B, 3 = C, 4 = A+B, 5 = A+C, 6 = B+C
const CLASSES_ACTIVES = [[1, 4, 5], [2, 4, 6], [3, 5, 6]]; // voix A, B, C présentes
const DUREE_EMPREINTE_MIN = 0.4;  // secondes minimales de parole seule pour calculer une empreinte
const DUREE_EMPREINTE_MAX = 6;    // au-delà, inutile (et plus lent)
const DUREE_VOIX_MIN = 0.15;      // ignore les micro-bruits < 150 ms
const ECART_FUSION = 0.3;         // deux passages séparés de moins de 0,3 s sont réunis
const SEUIL_PROBA_SEULE = 0.55;   // confiance minimale d'une trame de parole seule
const TRAMES_EROSION = 4;         // rogne ~68 ms aux bords des longs passages pour éviter les mélanges
const FONDU_ECHANTILLONS = 80;    // fondu de 5 ms entre plages non contiguës (évite les clics FFT)

let segmenteur = null;   // modèle pyannote chargé
let empreinteur = null;  // modèle WeSpeaker chargé
let extracteur = null;   // calcul des « fbank » pour WeSpeaker

// Adresses des fichiers à télécharger (elles servent aussi de clés dans le cache)
export function fichiersModelesVoix() {
  return Object.values(MODELES_VOIX).flatMap((id) => FICHIERS.map((f) => `${BASE_MODELES}${id}/${f}`));
}

export function modelesVoixCharges() {
  return Boolean(segmenteur && empreinteur);
}

// Charge les deux modèles en mémoire (ils doivent déjà être dans le cache)
export async function chargerModelesVoix() {
  if (modelesVoixCharges()) return;
  // Transformers.js va chercher les fichiers à l'adresse « hôte + modèle » :
  // le temps du chargement, l'hôte devient notre propre site.
  const hote = env.remoteHost;
  const modeleChemin = env.remotePathTemplate;
  env.remoteHost = BASE_MODELES;
  env.remotePathTemplate = "{model}/";
  try {
    const options = { dtype: "fp32", device: "wasm" };
    segmenteur = await PyAnnoteModel.from_pretrained(MODELES_VOIX.segmentation, options);
    empreinteur = await WeSpeakerResNetModel.from_pretrained(MODELES_VOIX.empreinte, options);
  } finally {
    env.remoteHost = hote;
    env.remotePathTemplate = modeleChemin;
  }
  extracteur = new WeSpeakerFeatureExtractor({
    num_mel_bins: 80,
    sampling_rate: FREQUENCE_VOIX,
    fbank_centering_span: null, // on retire la moyenne de toute la fenêtre
    min_num_frames: null,
  });
}

/**
 * Analyse une fenêtre d'audio (10 s au plus).
 * @param {Float32Array} audio échantillons à 16 kHz
 * @param {number} decalage début de la fenêtre dans l'audio complet (secondes)
 * @param {number} [fenetre=0] numéro de la fenêtre (pour éviter de fusionner deux voix simultanées)
 * @returns {Promise<Array<{
 *   empreinte: Float32Array|null,
 *   duree: number,
 *   confiance: number,
 *   segments: Array<{debut:number, fin:number}>,
 *   probsActives: Uint8Array,
 *   debutFenetre: number,
 *   nbTrames: number,
 *   fenetre: number,
 * }>>}
 */
export async function analyserFenetre(audio, decalage, fenetre = 0) {
  const { y } = await segmenteur({ x: new Tensor("float32", audio, [1, 1, audio.length]) });
  const [, nbTrames, nbClasses] = y.dims;
  const donnees = /** @type {Float32Array} */ (y.data);

  // Conversion en probabilités (softmax par trame) + classe la plus probable
  const probs = new Float32Array(nbTrames * nbClasses);
  const classes = new Uint8Array(nbTrames);
  for (let t = 0; t < nbTrames; t++) {
    const base = t * nbClasses;
    let maxVal = donnees[base];
    let meilleure = 0;
    for (let c = 1; c < nbClasses; c++) {
      if (donnees[base + c] > maxVal) {
        maxVal = donnees[base + c];
        meilleure = c;
      }
    }
    classes[t] = meilleure;

    let sommeExp = 0;
    for (let c = 0; c < nbClasses; c++) {
      const e = Math.exp(donnees[base + c] - maxVal);
      probs[base + c] = e;
      sommeExp += e;
    }
    const inv = sommeExp > 0 ? 1 / sommeExp : 1;
    for (let c = 0; c < nbClasses; c++) probs[base + c] *= inv;
  }

  const resultats = [];
  for (let voix = 0; voix < 3; voix++) {
    const actives = CLASSES_ACTIVES[voix];
    // 1) Probabilité de présence de cette voix à chaque trame (0..255 pour un transfert léger)
    const probsActives = new Uint8Array(nbTrames);
    for (let t = 0; t < nbTrames; t++) {
      const base = t * nbClasses;
      const p = probs[base + actives[0]] + probs[base + actives[1]] + probs[base + actives[2]];
      probsActives[t] = Math.max(0, Math.min(255, Math.round(p * 255)));
    }

    const segments = passages(probsActives, (p) => p >= 128, decalage);
    const dureeTotale = segments.reduce((s, seg) => s + (seg.fin - seg.debut), 0);
    if (segments.length === 0 || dureeTotale < DUREE_VOIX_MIN) continue;

    // 2) Extraction propre de l'audio où cette voix parle seule (pour WeSpeaker)
    const probsSeul = new Float32Array(nbTrames);
    for (let t = 0; t < nbTrames; t++) probsSeul[t] = probs[t * nbClasses + voix + 1];

    const { audio: seule, confiance } = audioSeulPropre(audio, classes, probsSeul, voix + 1);
    const duree = seule.length / FREQUENCE_VOIX;
    let empreinte = null;
    if (duree >= DUREE_EMPREINTE_MIN) empreinte = await calculerEmpreinte(seule);

    resultats.push({
      empreinte,
      duree,
      confiance,
      segments,
      probsActives,
      debutFenetre: decalage,
      nbTrames,
      fenetre,
    });
  }
  return resultats;
}

/**
 * Extrait une empreinte vocale de référence à partir d'un extrait audio court
 * (5 à 15 s d'une seule personne parlant pour créer un profil vocal).
 * @param {Float32Array} audio échantillons à 16 kHz
 * @returns {Promise<{empreinte: Float32Array|null, dureeParole: number}>}
 */
export async function calculerEmpreinteAudio(audio) {
  if (!modelesVoixCharges()) await chargerModelesVoix();
  const pasFenetre = 10 * FREQUENCE_VOIX;
  const segmentsPropres = [];
  let totalEchantillons = 0;
  let dureeParole = 0;
  const maxEchantillons = DUREE_EMPREINTE_MAX * FREQUENCE_VOIX;

  for (let debut = 0; debut < audio.length; debut += pasFenetre) {
    const tranche = audio.subarray(debut, Math.min(audio.length, debut + pasFenetre));
    if (tranche.length < Math.round(DUREE_EMPREINTE_MIN * FREQUENCE_VOIX)) break;

    const { y } = await segmenteur({ x: new Tensor("float32", tranche, [1, 1, tranche.length]) });
    const [, nbTrames, nbClasses] = y.dims;
    const donnees = /** @type {Float32Array} */ (y.data);

    const classes = new Uint8Array(nbTrames);
    const probs = new Float32Array(nbTrames * nbClasses);
    const comptes = [0, 0, 0];

    for (let t = 0; t < nbTrames; t++) {
      const base = t * nbClasses;
      let maxVal = donnees[base];
      let meilleure = 0;
      for (let c = 1; c < nbClasses; c++) {
        if (donnees[base + c] > maxVal) {
          maxVal = donnees[base + c];
          meilleure = c;
        }
      }
      classes[t] = meilleure;
      if (meilleure >= 1 && meilleure <= 3) comptes[meilleure - 1] += 1;

      let sommeExp = 0;
      for (let c = 0; c < nbClasses; c++) {
        const e = Math.exp(donnees[base + c] - maxVal);
        probs[base + c] = e;
        sommeExp += e;
      }
      const inv = sommeExp > 0 ? 1 / sommeExp : 1;
      for (let c = 0; c < nbClasses; c++) probs[base + c] *= inv;
    }

    // On retient la voix qui parle le plus dans cet extrait
    let voixPrincipale = 0;
    if (comptes[1] > comptes[voixPrincipale]) voixPrincipale = 1;
    if (comptes[2] > comptes[voixPrincipale]) voixPrincipale = 2;
    if (comptes[voixPrincipale] === 0) continue;

    const probsSeul = new Float32Array(nbTrames);
    for (let t = 0; t < nbTrames; t++) probsSeul[t] = probs[t * nbClasses + voixPrincipale + 1];

    const { audio: seule } = audioSeulPropre(tranche, classes, probsSeul, voixPrincipale + 1);
    dureeParole += seule.length / FREQUENCE_VOIX;
    if (seule.length > 0 && totalEchantillons < maxEchantillons) {
      const utile = seule.subarray(0, Math.min(seule.length, maxEchantillons - totalEchantillons));
      segmentsPropres.push(utile);
      totalEchantillons += utile.length;
    }
  }

  if (totalEchantillons < DUREE_EMPREINTE_MIN * FREQUENCE_VOIX) {
    return { empreinte: null, dureeParole };
  }

  const assemble = new Float32Array(totalEchantillons);
  let pos = 0;
  for (const seg of segmentsPropres) {
    assemble.set(seg, pos);
    pos += seg.length;
  }
  const brute = await calculerEmpreinte(assemble);
  return { empreinte: normaliserVecteur(brute), dureeParole };
}

// Moment (en secondes, dans la fenêtre) couvert par une trame
function debutTrame(t) {
  return (t * PAS_TRAME + (CHAMP_TRAME - PAS_TRAME) / 2) / FREQUENCE_VOIX;
}

// Regroupe les trames consécutives où « estActive » est vrai en passages {debut, fin}
function passages(tableau, estActive, decalage) {
  const liste = [];
  let debut = -1;
  for (let t = 0; t <= tableau.length; t++) {
    const active = t < tableau.length && estActive(tableau[t]);
    if (active && debut === -1) debut = t;
    if (!active && debut !== -1) {
      const p = { debut: decalage + debutTrame(debut), fin: decalage + debutTrame(t) };
      const precedent = liste.at(-1);
      if (precedent && p.debut - precedent.fin < ECART_FUSION) precedent.fin = p.fin;
      else liste.push(p);
      debut = -1;
    }
  }
  return liste;
}

// Repère les plages de parole seule fiables, érode leurs bordures près des transitions
// et privilégie les plages les plus longues pour calculer une empreinte nette.
function audioSeulPropre(audio, classes, probsSeul, classe) {
  const plagesErodees = extrairePlages(classes, probsSeul, classe, SEUIL_PROBA_SEULE, 6, TRAMES_EROSION);
  const minTrames = Math.ceil((DUREE_EMPREINTE_MIN * FREQUENCE_VOIX) / PAS_TRAME);
  const sommeTrames = (liste) => liste.reduce((s, p) => s + (p.fin - p.debut), 0);

  // Repli sans érosion pour ne pas perdre les répliques courtes légitimes
  const plages =
    sommeTrames(plagesErodees) >= minTrames
      ? plagesErodees
      : extrairePlages(classes, probsSeul, classe, 0.5, 4, 0);

  if (plages.length === 0) return { audio: new Float32Array(0), confiance: 0 };

  // On garde d'abord les passages continus les plus longs et les plus propres
  const triees = [...plages].sort((a, b) => b.fin - b.debut - (a.fin - a.debut));
  const maxEchantillons = DUREE_EMPREINTE_MAX * FREQUENCE_VOIX;
  const morceaux = [];
  let totalEchantillons = 0;
  let sommeProba = 0;
  let nbTramesPrises = 0;

  for (const p of triees) {
    if (totalEchantillons >= maxEchantillons) break;
    const idxDebut = Math.max(0, Math.round(debutTrame(p.debut) * FREQUENCE_VOIX));
    const idxFin = Math.min(audio.length, Math.round(debutTrame(p.fin) * FREQUENCE_VOIX));
    const longueur = Math.min(idxFin - idxDebut, maxEchantillons - totalEchantillons);
    if (longueur <= 0) continue;

    morceaux.push({ tramesDebut: p.debut, tramesFin: p.fin, extrait: audio.subarray(idxDebut, idxDebut + longueur) });
    totalEchantillons += longueur;

    const tramesCouvertes = Math.max(1, Math.min(p.fin - p.debut, Math.ceil(longueur / PAS_TRAME)));
    for (let t = p.debut; t < p.debut + tramesCouvertes; t++) sommeProba += probsSeul[t];
    nbTramesPrises += tramesCouvertes;
  }

  // On remet dans l'ordre chronologique avant d'assembler
  morceaux.sort((a, b) => a.tramesDebut - b.tramesDebut);

  const resultat = new Float32Array(totalEchantillons);
  let position = 0;
  for (let i = 0; i < morceaux.length; i++) {
    const ext = morceaux[i].extrait;
    resultat.set(ext, position);
    // Micro-fondu aux jonctions entre passages éloignés pour éviter les clics spectraux
    if (i > 0 && ext.length > FONDU_ECHANTILLONS * 2 && position > FONDU_ECHANTILLONS) {
      for (let k = 0; k < FONDU_ECHANTILLONS; k++) {
        const facteur = 0.5 * (1 - Math.cos((Math.PI * k) / FONDU_ECHANTILLONS));
        resultat[position + k] *= facteur;
        resultat[position - 1 - k] *= facteur;
      }
    }
    position += ext.length;
  }

  const confiance = nbTramesPrises > 0 ? sommeProba / nbTramesPrises : 0;
  return { audio: resultat, confiance };
}

function extrairePlages(classes, probsSeul, classe, seuilProba, minLongueur, erosion) {
  const brutes = [];
  let debut = -1;
  for (let t = 0; t <= classes.length; t++) {
    const ok = t < classes.length && classes[t] === classe && probsSeul[t] >= seuilProba;
    if (ok && debut === -1) debut = t;
    if (!ok && debut !== -1) {
      if (t - debut >= minLongueur) {
        let d = debut;
        let f = t;
        if (erosion > 0 && f - d >= minLongueur + erosion * 2) {
          d += erosion;
          f -= erosion;
        }
        brutes.push({ debut: d, fin: f });
      }
      debut = -1;
    }
  }
  return brutes;
}

async function calculerEmpreinte(audio) {
  const { input_features } = await extracteur(audio);
  const { embs } = await empreinteur({ feats: input_features });
  return new Float32Array(embs.data);
}

function normaliserVecteur(v) {
  let norme = 0;
  for (let i = 0; i < v.length; i++) norme += v[i] * v[i];
  norme = Math.sqrt(norme) || 1;
  const r = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) r[i] = v[i] / norme;
  return r;
}
