// ==========================================================
// Carte « Résultat » : texte horodaté, boutons Copier,
// Télécharger (.txt) et Effacer. Si les intervenants ont été reconnus,
// le texte est présenté par blocs : un bloc par prise de parole, et
// on peut renommer les intervenants ou corriger qui parle.
// ==========================================================

import { formaterHorodatage, nomDeFichier } from "../outils/format.js";
import {
  fusionnerIntervenants,
  compterOccurrences,
  remplacerDansPhrases,
} from "../outils/edition-texte.js";
import {
  decrireTranscription,
  enTexteBrut,
  enMarkdown,
  enSrt,
  enVtt,
} from "../outils/export-texte.js";
import { afficherMessage, cacherMessage } from "./messages.js";
import { demanderConfirmation, demanderFusion } from "./fenetres.js";
import {
  nomIntervenant,
  couleurIntervenant,
  creerPastille,
  creerBadgeChevauchement,
  creerLegende,
  majCompteursLegende,
  creerLigneCorrigible,
  demanderNom,
  changerIntervenant,
} from "./edition-intervenants.js";

const $ = (id) => document.getElementById(id);

/**
 * @param {object} options
 * @param {(transcription:object) => Promise<void>} options.surModification
 *        appelée après un renommage, une fusion ou une correction (pour l'enregistrer)
 * @param {((transcription:object) => number)|null} [options.surCorrectionsAuto]
 * @param {((transcription:object) => boolean)|null} [options.peutEcouter]
 * @param {((transcription:object, phrase:object, surFin:() => void) => Promise<void>)|null} [options.surEcouter]
 * @param {((transcription:object, numero:number) => Promise<{message:string, type?:string}|null>)|null} [options.surMemoriserVoix]
 */
export function creerCarteResultat({
  surModification,
  surCorrectionsAuto = null,
  peutEcouter = null,
  surEcouter = null,
  surMemoriserVoix = null,
}) {
  const carte = $("carte-resultat");
  const titre = $("resultat-titre");
  const infos = $("resultat-infos");
  const zoneIntervenants = $("resultat-intervenants");
  const barreOutils = $("resultat-outils");
  const boutonEditerTexte = $("bouton-editer-texte");
  const boutonRechercher = $("bouton-rechercher");
  const zoneRecherche = $("zone-recherche");
  const champRecherche = $("champ-recherche");
  const compteurRecherche = $("recherche-compteur");
  const caseFiltrer = $("recherche-filtrer");
  const caseCasse = $("recherche-casse");
  const champRemplacement = $("champ-remplacement");
  const boutonRemplacerTout = $("bouton-remplacer-tout");
  const boutonAppliquerCorrections = $("bouton-appliquer-corrections");
  const zoneMarqueurs = $("resultat-marqueurs");
  const zoneTexte = $("resultat-texte");
  const boutonCopier = $("bouton-copier");
  const boutonTelecharger = $("bouton-telecharger-txt");
  const boutonExports = $("bouton-exports");
  const zoneExports = $("zone-exports");
  const caseHorodatages = $("export-horodatages");
  const ligneExportIntervenants = $("export-intervenants-ligne");
  const caseExportIntervenants = $("export-intervenants");
  const boutonSrt = $("bouton-telecharger-srt");
  const boutonVtt = $("bouton-telecharger-vtt");
  const boutonMd = $("bouton-telecharger-md");
  const boutonEffacer = $("bouton-effacer");
  const message = $("resultat-message");

  let transcriptionAffichee = null;
  let enCorrection = false;   // mode « Corriger qui parle »
  let enEditionTexte = false; // mode « Modifier le texte »
  let enCoursActuel = false;
  let boutonEcouteActif = null;

  function reinitialiserEcoute() {
    if (boutonEcouteActif) {
      boutonEcouteActif.textContent = "▶️";
      boutonEcouteActif.setAttribute("aria-pressed", "false");
      boutonEcouteActif = null;
    }
  }

  function creerBoutonEcoute(t, phrase) {
    if (!surEcouter || !peutEcouter?.(t)) return null;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "bouton-ecoute";
    btn.textContent = "▶️";
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", `Réécouter le passage à ${formaterHorodatage(phrase.debut)}`);
    btn.title = "Réécouter ce passage";
    btn.addEventListener("click", async () => {
      const dejaActif = boutonEcouteActif === btn;
      reinitialiserEcoute();
      if (dejaActif) {
        await surEcouter(t, null, () => {});
        return;
      }
      boutonEcouteActif = btn;
      btn.textContent = "⏹️";
      btn.setAttribute("aria-pressed", "true");
      try {
        await surEcouter(t, phrase, () => {
          if (boutonEcouteActif === btn) reinitialiserEcoute();
        });
      } catch (erreur) {
        console.error(erreur);
        reinitialiserEcoute();
        afficherMessage(message, "Impossible de lire ce passage audio.", "erreur");
      }
    });
    return btn;
  }

  function telechargerTexte(contenu, extension, typeMime, libelle) {
    const fichier = new Blob([contenu], { type: `${typeMime};charset=utf-8` });
    const lien = document.createElement("a");
    lien.href = URL.createObjectURL(fichier);
    lien.download = nomDeFichier(transcriptionAffichee.titre, extension);
    lien.click();
    setTimeout(() => URL.revokeObjectURL(lien.href), 10000);
    afficherMessage(message, `✓ ${libelle} enregistré dans tes téléchargements.`, "succes");
  }

  boutonCopier.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(
        enTexteBrut(transcriptionAffichee, { avecEntete: false, avecHorodatages: caseHorodatages.checked })
      );
      afficherMessage(message, "✓ Texte copié. Tu peux le coller où tu veux.", "succes");
    } catch {
      afficherMessage(message, "La copie n'a pas fonctionné. Sélectionne le texte à la main.", "erreur");
    }
  });

  boutonTelecharger.addEventListener("click", () => {
    const contenu = enTexteBrut(transcriptionAffichee, {
      avecEntete: true,
      avecHorodatages: caseHorodatages.checked,
    });
    telechargerTexte(contenu, "txt", "text/plain", "Fichier texte (.txt)");
  });

  boutonExports.addEventListener("click", () => {
    const ouvrir = zoneExports.hidden;
    zoneExports.hidden = !ouvrir;
    boutonExports.setAttribute("aria-expanded", String(ouvrir));
  });

  boutonSrt.addEventListener("click", () => {
    const contenu = enSrt(transcriptionAffichee, { inclureIntervenants: caseExportIntervenants.checked });
    telechargerTexte(contenu, "srt", "application/x-subrip", "Sous-titres (.srt)");
  });

  boutonVtt.addEventListener("click", () => {
    const contenu = enVtt(transcriptionAffichee, { inclureIntervenants: caseExportIntervenants.checked });
    telechargerTexte(contenu, "vtt", "text/vtt", "Sous-titres (.vtt)");
  });

  boutonMd.addEventListener("click", () => {
    const contenu = enMarkdown(transcriptionAffichee, { avecHorodatages: caseHorodatages.checked });
    telechargerTexte(contenu, "md", "text/markdown", "Fichier Markdown (.md)");
  });

  boutonEffacer.addEventListener("click", () => {
    const etaitEnregistree = transcriptionAffichee?.id !== undefined;
    effacer();
    if (etaitEnregistree) {
      // Le message de la carte disparaît avec elle : on prévient via l'historique
      afficherMessage(
        $("historique-message"),
        "Le texte a été retiré de l'écran. Il reste disponible dans l'historique.",
        "info"
      );
    }
  });

  boutonEditerTexte.addEventListener("click", () => {
    if (!transcriptionAffichee || enCoursActuel) return;
    enEditionTexte = !enEditionTexte;
    if (enEditionTexte) enCorrection = false;
    afficher(transcriptionAffichee);
    if (!enEditionTexte) afficherMessage(message, "✓ Modification du texte terminée.", "succes");
  });

  boutonRechercher.addEventListener("click", () => {
    const ouvrir = zoneRecherche.hidden;
    zoneRecherche.hidden = !ouvrir;
    boutonRechercher.setAttribute("aria-expanded", String(ouvrir));
    if (ouvrir) {
      majRecherche();
      champRecherche.focus();
    } else if (caseFiltrer.checked) {
      caseFiltrer.checked = false;
      dessinerTexte();
    }
  });

  champRecherche.addEventListener("input", () => {
    majRecherche();
    if (caseFiltrer.checked) dessinerTexte();
  });
  caseCasse.addEventListener("change", () => {
    majRecherche();
    if (caseFiltrer.checked) dessinerTexte();
  });
  caseFiltrer.addEventListener("change", () => dessinerTexte());

  boutonRemplacerTout.addEventListener("click", async () => {
    const t = transcriptionAffichee;
    const recherche = champRecherche.value;
    const remplacement = champRemplacement.value;
    if (!t || !recherche) return;
    const options = { respecterCasse: caseCasse.checked };
    const { occurrences } = compterOccurrences(t.phrases, recherche, options);
    if (occurrences === 0) return;

    const ok = await demanderConfirmation({
      titre: "Remplacer tout",
      texte: `Remplacer « ${recherche} » par « ${remplacement} » (${occurrences} fois dans ce texte) ?`,
      libelleConfirmer: "Remplacer tout",
    });
    if (!ok) return;

    const nb = remplacerDansPhrases(t.phrases, recherche, remplacement, options);
    dessinerTexte();
    majRecherche();
    await enregistrer(`✓ ${nb} remplacement${nb > 1 ? "s" : ""} effectué${nb > 1 ? "s" : ""}.`);
  });

  boutonAppliquerCorrections?.addEventListener("click", async () => {
    const t = transcriptionAffichee;
    if (!t || !surCorrectionsAuto) return;
    const nb = surCorrectionsAuto(t);
    if (nb === 0) {
      afficherMessage(
        message,
        "Aucune correction appliquée (vérifie tes règles dans « Noms propres & vocabulaire »).",
        "info"
      );
      return;
    }
    dessinerTexte();
    majRecherche();
    await enregistrer(`✓ ${nb} correction${nb > 1 ? "s" : ""} automatique${nb > 1 ? "s" : ""} appliquée${nb > 1 ? "s" : ""}.`);
  });

  function majRecherche() {
    const t = transcriptionAffichee;
    const terme = champRecherche.value;
    if (!t || !terme) {
      compteurRecherche.textContent = "";
      boutonRemplacerTout.disabled = true;
      return;
    }
    const { occurrences, phrasesTouchees } = compterOccurrences(t.phrases, terme, {
      respecterCasse: caseCasse.checked,
    });
    compteurRecherche.textContent =
      occurrences === 0
        ? "Aucune correspondance trouvée."
        : `${occurrences} occurrence${occurrences > 1 ? "s" : ""} dans ${phrasesTouchees} phrase${phrasesTouchees > 1 ? "s" : ""}.`;
    boutonRemplacerTout.disabled = occurrences === 0;
  }

  function fermerRecherche() {
    zoneRecherche.hidden = true;
    boutonRechercher.setAttribute("aria-expanded", "false");
    champRecherche.value = "";
    champRemplacement.value = "";
    caseFiltrer.checked = false;
    caseCasse.checked = false;
    compteurRecherche.textContent = "";
    boutonRemplacerTout.disabled = true;
  }

  function effacer() {
    reinitialiserEcoute();
    surEcouter?.(null, null, () => {});
    transcriptionAffichee = null;
    enCorrection = false;
    enEditionTexte = false;
    enCoursActuel = false;
    fermerRecherche();
    zoneExports.hidden = true;
    boutonExports.setAttribute("aria-expanded", "false");
    zoneTexte.replaceChildren();
    zoneIntervenants.replaceChildren();
    if (zoneMarqueurs) {
      zoneMarqueurs.replaceChildren();
      zoneMarqueurs.hidden = true;
    }
    barreOutils.hidden = true;
    carte.hidden = true;
  }

  function phrasesVisibles(t) {
    const terme = !zoneRecherche.hidden && caseFiltrer.checked ? champRecherche.value : "";
    const entrees = t.phrases.map((phrase, index) => ({ phrase, index }));
    if (!terme) return entrees;
    const aiguille = caseCasse.checked ? terme : terme.toLowerCase();
    return entrees.filter(({ phrase }) => {
      const foin = caseCasse.checked ? phrase.texte : phrase.texte.toLowerCase();
      return foin.includes(aiguille);
    });
  }

  function dessinerTexte() {
    const t = transcriptionAffichee;
    if (!t) return;
    const modifiable = !enCoursActuel && t.phrases.length > 0;
    const visibles = phrasesVisibles(t);
    let lignes;

    if (modifiable && enEditionTexte) {
      lignes = visibles.map(({ phrase, index }) =>
        creerLigneEditable(t, phrase, index, (nouveau) => editerPhrase(phrase, nouveau), creerBoutonEcoute(t, phrase))
      );
    } else if (modifiable && avecIntervenants(t) && enCorrection) {
      lignes = visibles.map(({ phrase, index }) =>
        creerLigneCorrigible(
          t,
          phrase,
          index,
          (choix, ligne, idx) => corriger(phrase, choix, ligne, idx),
          creerBoutonEcoute(t, phrase)
        )
      );
    } else if (avecIntervenants(t)) {
      lignes = creerBlocs(t, visibles.map((v) => v.phrase), (phrase) => creerBoutonEcoute(t, phrase));
    } else {
      lignes = entrelacerMarqueurs(
        visibles.map(({ phrase }) => creerLigne(t, phrase, creerBoutonEcoute(t, phrase))),
        t.marqueurs,
        visibles.map((v) => v.phrase)
      );
    }

    if (lignes.length === 0) {
      const vide = document.createElement("p");
      vide.className = "note";
      vide.textContent =
        t.phrases.length > 0
          ? "Aucune phrase ne correspond à ta recherche."
          : enCoursActuel
            ? "Le texte apparaîtra ici au fur et à mesure…"
            : "Aucune parole détectée.";
      lignes.push(vide);
    }
    zoneTexte.replaceChildren(...lignes);
  }

  /**
   * Affiche une transcription (en cours ou terminée)
   * @param {object} transcription voir js/stockage/historique.js
   * @param {{enCours?: boolean}} options
   */
  function afficher(transcription, { enCours = false } = {}) {
    if (transcription !== transcriptionAffichee) {
      enCorrection = false;
      enEditionTexte = false;
      fermerRecherche();
      zoneExports.hidden = true;
      boutonExports.setAttribute("aria-expanded", "false");
    }
    transcriptionAffichee = transcription;
    enCoursActuel = enCours;
    carte.hidden = false;
    titre.textContent = transcription.titre;
    infos.textContent = decrireTranscription(transcription) + (enCours ? " · transcription en cours…" : "");

    // Liste des intervenants (renommer, fusionner, corriger) : seulement une fois le texte terminé
    const modifiableIntervenants = avecIntervenants(transcription) && !enCours;
    zoneIntervenants.hidden = !modifiableIntervenants;
    ligneExportIntervenants.hidden = !modifiableIntervenants;
    zoneIntervenants.replaceChildren(
      ...(modifiableIntervenants
        ? [
            creerLegende(transcription, {
              enCorrection,
              surRenommer: renommer,
              surFusionner: fusionner,
              surBasculerCorrection: basculerCorrection,
              surMemoriserVoix:
                surMemoriserVoix && peutEcouter?.(transcription) ? (numero) => memoriserVoix(numero) : null,
            }),
          ]
        : [])
    );

    const outilsVisibles = !enCours && transcription.phrases.length > 0;
    barreOutils.hidden = !outilsVisibles;
    boutonEditerTexte.setAttribute("aria-pressed", String(enEditionTexte));
    boutonEditerTexte.className = enEditionTexte ? "bouton bouton--principal bouton--petit" : "bouton bouton--petit";
    boutonEditerTexte.textContent = enEditionTexte ? "✓ Terminer la modification" : "✏️ Modifier le texte";
    if (!outilsVisibles) fermerRecherche();

    afficherMarqueurs(transcription);
    dessinerTexte();
    if (!zoneRecherche.hidden) majRecherche();

    const desactive = enCours || transcription.phrases.length === 0;
    boutonCopier.disabled = desactive;
    boutonTelecharger.disabled = desactive;
    boutonExports.disabled = desactive;
    if (desactive) {
      zoneExports.hidden = true;
      boutonExports.setAttribute("aria-expanded", "false");
    }
    boutonEffacer.disabled = enCours;
    cacherMessage(message);
  }

  async function memoriserVoix(numero) {
    const t = transcriptionAffichee;
    if (!t || !surMemoriserVoix) return;
    afficherMessage(message, "Extraction de l'empreinte vocale en cours…", "info");
    try {
      const retour = await surMemoriserVoix(t, numero);
      if (!retour) {
        cacherMessage(message);
        return;
      }
      afficher(t);
      afficherMessage(message, retour.message, retour.type || "succes");
    } catch (erreur) {
      console.error(erreur);
      afficherMessage(message, "Impossible de mémoriser cette voix pour le moment.", "erreur");
    }
  }

  function afficherMarqueurs(t) {
    if (!zoneMarqueurs) return;
    const liste = Array.isArray(t?.marqueurs)
      ? [...t.marqueurs].filter((m) => Number.isFinite(m?.instant)).sort((a, b) => a.instant - b.instant)
      : [];
    if (liste.length === 0) {
      zoneMarqueurs.hidden = true;
      zoneMarqueurs.replaceChildren();
      return;
    }
    zoneMarqueurs.hidden = false;
    zoneMarqueurs.replaceChildren(
      ...liste.map((m) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pilule-marqueur";
        btn.textContent = `📌 ${formaterHorodatage(m.instant)} · ${m.libelle}`;
        btn.addEventListener("click", () => allerAInstant(m.instant));
        return btn;
      })
    );
  }

  function allerAInstant(instant) {
    const candidats = [...zoneTexte.querySelectorAll("[data-debut]")];
    if (candidats.length === 0) return;
    let cible = candidats[0];
    let meilleurEcart = Infinity;
    for (const el of candidats) {
      const d = Number(el.dataset.debut);
      const ecart = Math.abs(d - instant);
      if (ecart < meilleurEcart) {
        meilleurEcart = ecart;
        cible = el;
      }
      if (d >= instant) break;
    }
    const reduire = matchMedia("(prefers-reduced-motion: reduce)").matches;
    cible.scrollIntoView({ behavior: reduire ? "auto" : "smooth", block: "center" });
  }

  // Renomme un intervenant : le nom change partout (il n'est rangé qu'à un endroit)
  async function renommer(numero) {
    const t = transcriptionAffichee;
    const nouveau = await demanderNom(nomIntervenant(t, numero));
    if (!nouveau) return;
    t.intervenants[numero] = { ...t.intervenants[numero], nom: nouveau };
    afficher(t);
    await enregistrer("✓ Nom changé partout dans ce texte.");
  }

  // Fusionne un intervenant dans un autre (pratique quand la détection a divisé une même voix)
  async function fusionner(source) {
    const t = transcriptionAffichee;
    if (!t || t.intervenants.length < 2) return;
    const nomSource = nomIntervenant(t, source);
    const cibles = t.intervenants
      .map((_, indice) => ({ indice, nom: nomIntervenant(t, indice) }))
      .filter((c) => c.indice !== source);
    const cible = await demanderFusion({ nomSource, cibles });
    if (cible === null) return;
    const nomCible = nomIntervenant(t, cible);
    const nouvelIndice = fusionnerIntervenants(t, source, cible);
    if (nouvelIndice < 0) return;
    afficher(t);
    await enregistrer(`✓ « ${nomSource} » fusionné dans « ${nomCible} ».`);
  }

  function basculerCorrection() {
    enCorrection = !enCorrection;
    if (enCorrection) enEditionTexte = false;
    afficher(transcriptionAffichee);
    if (!enCorrection) afficherMessage(message, "✓ Corrections terminées.", "succes");
  }

  // Attribue une phrase à un autre intervenant sans perdre la position ni le focus clavier
  async function corriger(phrase, choix, ligneEl, indexPhrase) {
    const t = transcriptionAffichee;
    const nouveauCree = changerIntervenant(t, phrase, choix);
    if (nouveauCree) {
      // Un nouvel intervenant a été ajouté : on redessine les listes, puis on rend le focus
      const defilement = zoneTexte.scrollTop;
      afficher(t);
      zoneTexte.scrollTop = defilement;
      zoneTexte.querySelector(`[data-index-phrase="${indexPhrase}"] select`)?.focus();
    } else {
      // Mise à jour directe : instantanée même sur des milliers de phrases, focus conservé
      ligneEl.style.setProperty("--couleur-voix", couleurIntervenant(phrase.intervenant));
      majCompteursLegende(zoneIntervenants, t);
      infos.textContent = decrireTranscription(t);
    }
    await enregistrer(`✓ Phrase attribuée à « ${nomIntervenant(t, phrase.intervenant)} ».`);
  }

  async function editerPhrase(phrase, nouveauTexte) {
    const propre = nouveauTexte.replace(/\s+/g, " ").trim();
    if (!propre || propre === phrase.texte) return false;
    phrase.texte = propre;
    if (!zoneRecherche.hidden) majRecherche();
    await enregistrer("✓ Texte modifié et enregistré.");
    return true;
  }

  // Enregistre la modification dans l'historique et prévient l'utilisateur
  async function enregistrer(texteSucces) {
    try {
      await surModification(transcriptionAffichee);
      afficherMessage(message, texteSucces, "succes");
    } catch (erreur) {
      console.error(erreur);
      afficherMessage(message, "Le changement est affiché mais n'a pas pu être enregistré dans l'historique.", "erreur");
    }
  }

  return {
    afficher,

    // Fait défiler l'écran jusqu'au résultat
    montrer() {
      // Défilement doux, sauf si le téléphone demande de réduire les animations
      const reduire = matchMedia("(prefers-reduced-motion: reduce)").matches;
      carte.scrollIntoView({ behavior: reduire ? "auto" : "smooth", block: "start" });
    },

    // Numéro dans l'historique de la transcription affichée
    get idAffiche() {
      return transcriptionAffichee?.id;
    },

    // Met à jour le titre si la transcription affichée est renommée dans l'historique
    majTitre(nouveauTitre) {
      if (!transcriptionAffichee) return;
      transcriptionAffichee.titre = nouveauTitre;
      titre.textContent = nouveauTitre;
    },

    effacer,
  };
}

// Les intervenants ont-ils été reconnus pour cette transcription ?
function avecIntervenants(t) {
  return Array.isArray(t.intervenants) && t.intervenants.length > 0;
}

// Une phrase : [▶️] [00:12] Texte (+ badge éventuel de voix simultanées)
function creerLigne(t, phrase, boutonEcoute = null) {
  const ligne = document.createElement("p");
  ligne.dataset.debut = String(phrase.debut ?? 0);
  const heure = document.createElement("time");
  heure.textContent = formaterHorodatage(phrase.debut);
  if (boutonEcoute) ligne.append(boutonEcoute, " ", heure, " ", phrase.texte);
  else ligne.append(heure, " ", phrase.texte);
  if (phrase.chevauchement) ligne.append(creerBadgeChevauchement(t, phrase));
  return ligne;
}

// Une phrase modifiable en mode « Modifier le texte »
function creerLigneEditable(t, phrase, index, surModifier, boutonEcoute = null) {
  const ligne = document.createElement("div");
  ligne.className = "ligne-editable";
  ligne.dataset.debut = String(phrase.debut ?? 0);
  const avecVoix = avecIntervenants(t);
  if (avecVoix) ligne.style.setProperty("--couleur-voix", couleurIntervenant(phrase.intervenant));

  const entete = document.createElement("label");
  entete.className = "ligne-editable__entete";
  const idChamp = `phrase-edit-${index}`;
  entete.htmlFor = idChamp;

  const heure = document.createElement("time");
  heure.textContent = formaterHorodatage(phrase.debut);
  if (boutonEcoute) entete.append(boutonEcoute, " ");
  if (avecVoix) {
    entete.append(creerPastille(), nomIntervenant(t, phrase.intervenant ?? 0), " · ", heure);
  } else {
    entete.append(heure);
  }

  if (phrase.chevauchement) {
    entete.append(" ", creerBadgeChevauchement(t, phrase));
  }

  const champ = document.createElement("textarea");
  champ.id = idChamp;
  champ.className = "champ-phrase";
  champ.rows = Math.max(2, Math.min(5, Math.ceil(phrase.texte.length / 45)));
  champ.value = phrase.texte;
  champ.addEventListener("change", async () => {
    const modifie = await surModifier(champ.value);
    if (!modifie) champ.value = phrase.texte; // évite une phrase vide par erreur
  });

  ligne.append(entete, champ);
  return ligne;
}

// Regroupe les phrases consécutives d'un même intervenant dans un bloc.
// Chaque bloc a une couleur ET le nom écrit (pour ne pas dépendre de la couleur seule).
function creerBlocs(t, phrases = t.phrases, creerEcoute = () => null) {
  const marqueurs = Array.isArray(t.marqueurs)
    ? [...t.marqueurs].filter((m) => Number.isFinite(m?.instant)).sort((a, b) => a.instant - b.instant)
    : [];
  let idxM = 0;
  const blocs = [];
  let courant = null;

  for (const phrase of phrases) {
    while (idxM < marqueurs.length && marqueurs[idxM].instant <= (phrase.debut ?? 0)) {
      blocs.push(creerBandeauMarqueur(marqueurs[idxM++]));
      courant = null;
    }
    if (!courant || courant.intervenant !== phrase.intervenant) {
      const bloc = document.createElement("div");
      bloc.className = "bloc-voix";
      bloc.style.setProperty("--couleur-voix", couleurIntervenant(phrase.intervenant));
      const nom = document.createElement("p");
      nom.className = "bloc-voix__nom";
      nom.append(creerPastille(), nomIntervenant(t, phrase.intervenant ?? 0));
      bloc.append(nom);
      blocs.push(bloc);
      courant = { intervenant: phrase.intervenant, bloc };
    }
    courant.bloc.append(creerLigne(t, phrase, creerEcoute(phrase)));
  }
  while (idxM < marqueurs.length) blocs.push(creerBandeauMarqueur(marqueurs[idxM++]));
  return blocs;
}

function entrelacerMarqueurs(lignes, marqueursBruts, phrases) {
  const marqueurs = Array.isArray(marqueursBruts)
    ? [...marqueursBruts].filter((m) => Number.isFinite(m?.instant)).sort((a, b) => a.instant - b.instant)
    : [];
  if (marqueurs.length === 0) return lignes;
  const resultat = [];
  let idxM = 0;
  for (let i = 0; i < lignes.length; i++) {
    const d = phrases[i]?.debut ?? 0;
    while (idxM < marqueurs.length && marqueurs[idxM].instant <= d) {
      resultat.push(creerBandeauMarqueur(marqueurs[idxM++]));
    }
    resultat.push(lignes[i]);
  }
  while (idxM < marqueurs.length) resultat.push(creerBandeauMarqueur(marqueurs[idxM++]));
  return resultat;
}

function creerBandeauMarqueur(m) {
  const p = document.createElement("p");
  p.className = "marqueur-inline";
  p.dataset.debut = String(m.instant);
  p.textContent = `📌 ${formaterHorodatage(m.instant)} — ${m.libelle}`;
  return p;
}
