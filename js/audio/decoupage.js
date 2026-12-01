// ==========================================================
// Découpage des audios longs en morceaux.
//
// Whisper ne sait traiter que 30 secondes à la fois. On découpe donc
// l'audio en morceaux d'environ 26–28 s, soit :
//   - guidés par les tours de parole (quand la diarisation est active) :
//     on coupe de préférence entre deux intervenants différents ;
//   - sinon dans les silences les plus calmes (trame de 300 ms), avec un
//     léger chevauchement d'1 seconde entre deux morceaux.
// ==========================================================

import { extraireMono } from "./decoder-audio.js";

const DUREE_MAX = 28;          // longueur maximale d'un morceau (s)
const DEBUT_RECHERCHE = 20;    // on cherche un silence entre 20 s…
const CHEVAUCHEMENT = 1;       // … et 28 s ; chevauchement d'1 s
const TRAME = 0.3;             // on mesure le volume sur des fenêtres de 0,3 s
const PAS_SILENCE = 0.05;      // glissement de 50 ms pour trouver le creux le plus net

/**
 * Calcule les morceaux à transcrire (découpage générique par silences).
 * Chaque morceau : { debut, fin, debutLecture }
 * @param {AudioBuffer|import("../capture/piste-audio.js").PisteAudio} audio
 * @returns {Array<{debut:number, fin:number, debutLecture:number}>}
 */
export function decouperEnMorceaux(audio) {
  const dureeTotale = audio.duration;
  const morceaux = [];
  let debut = 0;

  while (debut < dureeTotale) {
    const debutLecture = Math.max(0, debut - CHEVAUCHEMENT);
    let fin;
    if (dureeTotale - debutLecture <= DUREE_MAX + 0.5) {
      fin = dureeTotale; // dernier morceau
    } else {
      fin = trouverSilence(audio, debut + (DEBUT_RECHERCHE - CHEVAUCHEMENT), debutLecture + DUREE_MAX);
    }
    morceaux.push({ debut, fin, debutLecture });
    debut = fin;
  }
  return morceaux;
}

/**
 * Découpe l'audio en s'appuyant sur les tours de parole détectés par la diarisation :
 * évite de mélanger plusieurs interlocuteurs dans un même bloc Whisper et saute
 * les longs silences vides où Whisper a tendance à inventer des phrases.
 * @param {Array<{debut:number, fin:number, intervenant:number}>} tours
 * @param {number} dureeTotale
 * @param {AudioBuffer|import("../capture/piste-audio.js").PisteAudio|null} [audio=null]
 * @param {object} [options]
 * @returns {Array<{debut:number, fin:number, debutLecture:number}>|null}
 */
export function decouperSelonTours(
  tours,
  dureeTotale,
  audio = null,
  { dureeMax = 26, marge = 0.25, pauseCoupure = 0.45, chevauchement = 0.5 } = {}
) {
  if (!tours || tours.length === 0) return null;

  const tries = [...tours]
    .filter((t) => t.fin > t.debut)
    .sort((a, b) => a.debut - b.debut);
  if (tries.length === 0) return null;

  // 1) Regroupe les tours contigus en blocs cohérents
  const groupes = [];
  let courant = { debut: tries[0].debut, fin: tries[0].fin, intervenant: tries[0].intervenant };

  for (let i = 1; i < tries.length; i++) {
    const t = tries[i];
    const dureeSiFusion = Math.max(courant.fin, t.fin) - courant.debut;
    const pause = t.debut - courant.fin;
    const changementVoix = t.intervenant !== courant.intervenant;
    const couperSurVoix = changementVoix && (pause >= pauseCoupure || courant.fin - courant.debut >= 6);

    if (dureeSiFusion > dureeMax || pause >= 2.0 || couperSurVoix) {
      groupes.push(courant);
      courant = { debut: t.debut, fin: t.fin, intervenant: t.intervenant };
    } else {
      courant.fin = Math.max(courant.fin, t.fin);
      courant.intervenant = t.intervenant;
    }
  }
  groupes.push(courant);

  // 2) Ajoute une petite marge de sécurité sans empiéter sur le groupe voisin,
  //    et sous-découpe si un tour isolé dépasse dureeMax.
  const morceaux = [];
  for (let i = 0; i < groupes.length; i++) {
    const precedent = i > 0 ? groupes[i - 1] : null;
    const suivant = i < groupes.length - 1 ? groupes[i + 1] : null;

    let debut = Math.max(0, groupes[i].debut - marge);
    if (precedent) {
      const bornePrecedente = Math.min(precedent.fin + marge, (precedent.fin + groupes[i].debut) / 2);
      debut = Math.max(debut, bornePrecedente);
    }

    let fin = Math.min(dureeTotale, groupes[i].fin + marge);
    if (suivant) {
      const borneSuivante = Math.max(groupes[i].fin, (groupes[i].fin + suivant.debut) / 2);
      fin = Math.min(fin, borneSuivante);
    }

    if (fin - debut <= 0.1) continue;

    if (fin - debut <= dureeMax + 0.5) {
      morceaux.push({ debut, fin, debutLecture: debut });
    } else {
      let cur = debut;
      while (cur < fin) {
        const debutLecture = cur === debut ? debut : Math.max(debut, cur - chevauchement);
        let finSous;
        if (fin - debutLecture <= dureeMax + 0.5) {
          finSous = fin;
        } else if (audio) {
          finSous = trouverSilence(audio, cur + Math.max(8, dureeMax - 8), debutLecture + dureeMax);
        } else {
          finSous = debutLecture + dureeMax;
        }
        morceaux.push({ debut: cur, fin: finSous, debutLecture });
        cur = finSous;
      }
    }
  }

  return morceaux.length > 0 ? morceaux : null;
}

// Renvoie le moment le plus calme entre « de » et « a » (en secondes)
function trouverSilence(audio, de, a) {
  const passage = extraireMono(audio, de, a);
  const taille = Math.min(passage.length, Math.max(1, Math.round(TRAME * audio.sampleRate)));
  const pas = Math.max(1, Math.round(PAS_SILENCE * audio.sampleRate));
  let meilleur = a;
  let volumeMin = Infinity;
  for (let i = 0; i + taille <= passage.length; i += pas) {
    const volume = volumeMoyen(passage.subarray(i, i + taille));
    if (volume < volumeMin) {
      volumeMin = volume;
      meilleur = de + (i + taille / 2) / audio.sampleRate;
    }
  }
  return meilleur;
}

// Volume moyen d'une série d'échantillons (« RMS »)
export function volumeMoyen(echantillons) {
  let somme = 0;
  for (let i = 0; i < echantillons.length; i++) somme += echantillons[i] * echantillons[i];
  return Math.sqrt(somme / Math.max(1, echantillons.length));
}

// Un morceau presque muet ? On l'ignore : Whisper a tendance à
// « inventer » des phrases quand on lui donne du silence.
export function estSilencieux(echantillons) {
  let pic = 0;
  for (let i = 0; i < echantillons.length; i++) {
    const v = Math.abs(echantillons[i]);
    if (v > pic) pic = v;
  }
  return pic < 0.012 && volumeMoyen(echantillons) < 0.0015;
}
