// ==========================================================
// Transcription d'une capture en direct (Mode JDR), APRÈS la session :
//   1. ma piste (mon micro) → atténuation de l'écho du casque, puis texte à mon nom ;
//   2. reconnaissance des intervenants sur la piste des autres joueurs (avant
//      transcription, pour découper par tours de parole et éviter de mélanger) ;
//   3. transcription de la piste des autres joueurs ;
//   4. attribution des voix et fusion des deux textes dans l'ordre chronologique.
//
// L'avancement est sauvegardé après chaque étape et chaque morceau dans la fiche
// de la capture : si la page est fermée, la transcription reprendra là où
// elle s'était arrêtée.
// ==========================================================

import { chargerPiste } from "./piste-audio.js";
import { mettreAJourCapture } from "../stockage/captures.js";
import { transcrireAudio } from "../transcription/transcrire-audio.js";
import { regrouperEnPhrases } from "../transcription/assemblage.js";
import { pretraiterAudio } from "../audio/pretraitement.js";
import { diariserAudio } from "../voix/diariser-audio.js";
import { attribuerIntervenants } from "../voix/attribution.js";
import { codeErreur } from "../transcription/erreurs.js";
import { texteEchecVoix } from "../interface/messages.js";

/**
 * @param {object} fiche fiche de la capture (voir js/stockage/captures.js)
 * @param {object} options
 * @param {import("../transcription/client-moteur.js").MoteurTranscription} options.moteur
 * @param {string} options.langue
 * @param {string} options.qualite
 * @param {string} [options.lexique=""]
 * @param {boolean} [options.decodageSoigne=false]
 * @param {"standard"|"approfondie"} [options.modeAnalyse="approfondie"]
 * @param {Array<{nom:string, empreinte:number[]|Float32Array}>} [options.profils=[]]
 * @param {() => boolean} options.doitArreter
 * @param {(phrases:Array, intervenants:Array) => void} options.surTexte  texte provisoire
 * @param {(piste:"micro"|"autres", numero:number, total:number, resteEstime:number|null) => void} options.surAvancement
 * @param {(numero:number, total:number) => void} options.surDiarisation
 * @returns {Promise<{phrases:Array, intervenants:Array, interrompue:boolean, infoVoix:string|null}>}
 */
export async function transcrireCapture(
  fiche,
  {
    moteur,
    langue,
    qualite,
    lexique = "",
    decodageSoigne = false,
    modeAnalyse = "approfondie",
    profils = [],
    doitArreter,
    surTexte,
    surAvancement,
    surDiarisation,
  }
) {
  // Reprise possible seulement avec la même langue et la même qualité
  const memeReglages = fiche.avancement?.langue === langue && fiche.avancement?.qualite === qualite;
  const av = memeReglages
    ? fiche.avancement
    : {
        langue,
        qualite,
        micro: { morceau: 0, segments: [], fini: false },
        autres: { morceau: 0, segments: [], fini: false },
        diarisationFaite: false,
        tours: null,
        nomsVoix: null,
        infoVoix: null,
      };
  fiche.avancement = av;

  const nomAutres = fiche.nombreAutres === "1" ? "Intervenant 1" : "Autres joueurs";
  const intervenantsProvisoires = [{ nom: fiche.nomJoueur }, { nom: nomAutres }];
  const afficherProvisoire = () =>
    surTexte(
      fusionner(av.micro.segments, av.autres.segments.map((s) => ({ ...s, intervenant: 0 }))),
      intervenantsProvisoires
    );

  let pisteAutres = null;
  const obtenirPisteAutres = async () => {
    if (!pisteAutres) pisteAutres = await chargerPiste(fiche.id, "autres");
    return pisteAutres;
  };

  // 1) Piste micro (avec atténuation de l'écho éventuel du casque provenant des autres)
  if (!av.micro.fini) {
    const pisteMicro = await chargerPiste(fiche.id, "micro");
    const refAutres = await obtenirPisteAutres();
    const { interrompue } = await transcrireAudio(pisteMicro, {
      moteur,
      langue,
      lexique,
      decodageSoigne,
      audioReferenceEcho: refAutres,
      doitArreter,
      reprise: av.micro,
      surAvancement: (segments, numero, total, resteEstime) => {
        av.micro.segments = segments;
        afficherProvisoire();
        surAvancement("micro", numero, total, resteEstime);
      },
      surMorceauFini: async (segments, morceauSuivant) => {
        av.micro = { morceau: morceauSuivant, segments: [...segments], fini: false };
        await mettreAJourCapture(fiche);
      },
    });
    if (interrompue) return { phrases: [], intervenants: [], interrompue: true, infoVoix: null };
    av.micro.fini = true;
    await mettreAJourCapture(fiche);
  }

  // 2) Reconnaissance des intervenants parmi les autres joueurs (AVANT de transcrire
  //    leur piste, afin de découper les morceaux sur les tours de parole).
  if (fiche.nombreAutres !== "1" && !av.diarisationFaite && !av.autres.fini) {
    try {
      const audioAutres = await obtenirPisteAutres();
      const resultatDiar = await diariserAudio(audioAutres, {
        moteur,
        nombreVoix: fiche.nombreAutres === "auto" ? null : Number(fiche.nombreAutres),
        modeAnalyse,
        profils,
        doitArreter,
        surAvancement: surDiarisation,
        pretraiter: pretraiterAudio,
      });
      if (resultatDiar === null) {
        return { phrases: [], intervenants: [], interrompue: true, infoVoix: null };
      }
      av.tours = resultatDiar.tours;
      av.nomsVoix = resultatDiar.noms;
      av.diarisationFaite = true;
      await mettreAJourCapture(fiche);
    } catch (erreur) {
      console.warn("Reconnaissance des intervenants impossible :", erreur);
      av.tours = null;
      av.nomsVoix = null;
      av.diarisationFaite = true;
      av.infoVoix = texteEchecVoix(erreur.code ?? codeErreur(erreur)).replace(
        "sans distinction de voix",
        "les autres joueurs sont regroupés sous « Autres joueurs »"
      );
      await mettreAJourCapture(fiche);
    }
  }

  // 3) Piste des autres joueurs (guidée par les tours détectés)
  if (!av.autres.fini) {
    const audioAutres = await obtenirPisteAutres();
    const { interrompue } = await transcrireAudio(audioAutres, {
      moteur,
      langue,
      tours: av.tours,
      lexique,
      decodageSoigne,
      doitArreter,
      reprise: av.autres,
      surAvancement: (segments, numero, total, resteEstime) => {
        av.autres.segments = segments;
        afficherProvisoire();
        surAvancement("autres", numero, total, resteEstime);
      },
      surMorceauFini: async (segments, morceauSuivant) => {
        av.autres = { morceau: morceauSuivant, segments: [...segments], fini: false };
        await mettreAJourCapture(fiche);
      },
    });
    if (interrompue) return { phrases: [], intervenants: [], interrompue: true, infoVoix: null };
    av.autres.fini = true;
    await mettreAJourCapture(fiche);
  }

  // 4) Attribution des voix et fusion : moi = intervenant 0, les autres à partir de 1
  let autres = av.autres.segments.map((s) => ({ ...s, intervenant: 0 }));
  let nomsAutres = [nomAutres];
  const infoVoix = av.infoVoix ?? null;

  if (fiche.nombreAutres !== "1" && av.tours && av.tours.length > 0 && av.autres.segments.length > 0) {
    const { segments, nombre, noms } = attribuerIntervenants(av.autres.segments, av.tours, av.nomsVoix);
    if (nombre > 0) {
      autres = segments;
      nomsAutres = noms;
    }
  }

  return {
    phrases: fusionner(av.micro.segments, autres),
    intervenants: [{ nom: fiche.nomJoueur }, ...nomsAutres.map((nom) => ({ nom }))],
    interrompue: false,
    infoVoix,
  };
}

// Regroupe chaque piste en phrases, puis mélange le tout dans l'ordre du temps.
// Mes phrases portent l'intervenant 0 ; celles des autres, leur numéro + 1.
function fusionner(segmentsMoi, segmentsAutres) {
  const moi = regrouperEnPhrases(segmentsMoi.map((s) => ({ ...s, intervenant: 0 })));
  const autres = regrouperEnPhrases(segmentsAutres.map((s) => ({ ...s, intervenant: (s.intervenant ?? 0) + 1 })));
  return [...moi, ...autres].sort((a, b) => a.debut - b.debut);
}
