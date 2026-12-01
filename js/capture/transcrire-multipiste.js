// ==========================================================
// Transcription multipiste synchronisée (Mode JDR).
//
// Idéal quand chaque joueur est enregistré sur son propre fichier audio
// (ex. bot Discord Craig, OBS, Audacity). Chaque piste est décodée puis
// transcrite l'une après l'autre pour économiser la mémoire, avant de
// rassembler toutes les répliques par ordre chronologique.
// ==========================================================

import { decoderAudio } from "../audio/decoder-audio.js";
import { transcrireAudio } from "../transcription/transcrire-audio.js";
import { regrouperEnPhrases } from "../transcription/assemblage.js";

/**
 * Déduit un nom de joueur lisible depuis le nom d'un fichier piste
 * (ex. « 1-alice_123456.flac » → « alice »).
 * @param {string} nomFichier
 * @param {number} [index=0]
 * @returns {string}
 */
export function nettoyerNomPiste(nomFichier, index = 0) {
  let base = String(nomFichier || "")
    .replace(/\.[^.]+$/, "")
    .replace(/^\d+[-_\s]+/, "")
    .replace(/[-_]\d{3,}$/, "")
    .replace(/[_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!base || /^\d+$/.test(base)) return `Joueur ${index + 1}`;
  if (base.length > 40) base = base.slice(0, 40).trim();
  return base.charAt(0).toUpperCase() + base.slice(1);
}

/**
 * Transcrit plusieurs pistes audio synchronisées (une par joueur).
 * @param {Array<{fichier: File|Blob, nom: string}>} pistes
 * @param {object} options
 * @param {import("../transcription/client-moteur.js").MoteurTranscription} options.moteur
 * @param {string} options.langue
 * @param {string} [options.lexique=""]
 * @param {boolean} [options.decodageSoigne=false]
 * @param {() => boolean} options.doitArreter
 * @param {(phrases:Array, intervenants:Array) => void} options.surTexte
 * @param {(pisteIdx:number, totalPistes:number, nomPiste:string, numero:number, total:number, resteEstime:number|null) => void} options.surAvancement
 * @returns {Promise<{phrases:Array, intervenants:Array, duree:number, interrompue:boolean}>}
 */
export async function transcrireMultipiste(
  pistes,
  { moteur, langue, lexique = "", decodageSoigne = false, doitArreter, surTexte, surAvancement }
) {
  const intervenants = pistes.map((p, idx) => ({ nom: p.nom || `Joueur ${idx + 1}` }));
  const phrasesParPiste = pistes.map(() => []);
  let dureeMax = 0;

  const fusionnerTout = () =>
    phrasesParPiste
      .flat()
      .sort((a, b) => a.debut - b.debut);

  for (let k = 0; k < pistes.length; k++) {
    if (doitArreter()) {
      return { phrases: fusionnerTout(), intervenants, duree: dureeMax, interrompue: true };
    }
    const piste = pistes[k];
    const audio = await decoderAudio(piste.fichier);
    dureeMax = Math.max(dureeMax, audio.duration || 0);

    const { segments, interrompue } = await transcrireAudio(audio, {
      moteur,
      langue,
      lexique,
      decodageSoigne,
      doitArreter,
      surAvancement: (segs, numero, total, resteEstime) => {
        phrasesParPiste[k] = regrouperEnPhrases(segs.map((s) => ({ ...s, intervenant: k })));
        surTexte(fusionnerTout(), intervenants);
        surAvancement(k, pistes.length, intervenants[k].nom, numero, total, resteEstime);
      },
    });

    phrasesParPiste[k] = regrouperEnPhrases(segments.map((s) => ({ ...s, intervenant: k })));
    if (interrompue) {
      return { phrases: fusionnerTout(), intervenants, duree: dureeMax, interrompue: true };
    }
  }

  return {
    phrases: fusionnerTout(),
    intervenants,
    duree: dureeMax,
    interrompue: false,
  };
}
