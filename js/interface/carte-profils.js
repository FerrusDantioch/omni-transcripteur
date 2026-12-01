// ==========================================================
// Bloc « Profils vocaux — Tour de table » (dans le Mode JDR).
// Permet d'enregistrer 5 à 15 secondes de voix par joueur (ou d'importer
// un court extrait audio) afin de reconnaître automatiquement chaque
// participant d'une séance ou d'une conversation à l'autre.
// ==========================================================

import { Enregistreur } from "../audio/enregistreur.js";
import { decoderAudio, extraireMono } from "../audio/decoder-audio.js";
import { pretraiterAudio } from "../audio/pretraitement.js";
import { codeErreur } from "../transcription/erreurs.js";
import { formaterHorodatage, formaterDuree } from "../outils/format.js";
import { listerProfils, ajouterProfil, mettreAJourProfil, supprimerProfil } from "../stockage/profils-voix.js";
import { afficherMessage, cacherMessage, texteErreur } from "./messages.js";
import { demanderTexte, demanderConfirmation } from "./fenetres.js";

const $ = (id) => document.getElementById(id);

const DUREE_PAROLE_MIN = 1.5; // secondes minimales de parole claire pour créer un profil fiable
const EXTRAIT_IMPORT_MAX = 20; // secondes maximales lues lors de l'import d'un extrait

export function creerCarteProfils({ moteur, coeurs, surDebutTravail, surFinTravail, surChangement }) {
  const champNom = $("profil-nom");
  const boutonMicro = $("bouton-profil-micro");
  const boutonFichier = $("bouton-profil-fichier");
  const champFichier = $("champ-profil-fichier");
  const zoneEnregistrement = $("profil-enregistrement");
  const chrono = $("profil-chrono");
  const boutonValider = $("bouton-profil-valider");
  const boutonAnnuler = $("bouton-profil-annuler");
  const message = $("profil-message");
  const liste = $("liste-profils");
  const vide = $("profils-vide");

  const enregistreur = new Enregistreur();
  let minuteur = null;
  let occupeLocal = false;
  let profils = [];

  async function charger() {
    try {
      profils = await listerProfils();
    } catch (erreur) {
      console.error("Lecture des profils vocaux impossible :", erreur);
      profils = [];
    }
    afficherListe();
    surChangement?.(profilsActifs());
  }

  function profilsActifs() {
    return profils.filter((p) => p.actif !== false);
  }

  function nomSaisi() {
    return champNom.value.replace(/\s+/g, " ").trim().slice(0, 40) || `Joueur ${profils.length + 1}`;
  }

  function definirOccupation(actif) {
    occupeLocal = actif;
    majBoutons(!actif);
    if (actif) surDebutTravail?.();
    else surFinTravail?.();
  }

  function majBoutons(actif) {
    const etat = actif && !occupeLocal;
    champNom.disabled = !etat;
    boutonMicro.disabled = !etat;
    boutonFichier.disabled = !etat;
    for (const el of liste.querySelectorAll("input, button")) el.disabled = !etat;
  }

  async function enregistrerEmpreinteDepuisAudio(echantillons, nom) {
    afficherMessage(message, "Analyse de la voix en cours… (télécharge les modèles de voix si besoin)", "info");
    const audioPret = pretraiterAudio(echantillons);
    const { empreinte, dureeParole } = await moteur.demander(
      "extraireEmpreinte",
      { audio: audioPret, coeurs: coeurs() },
      [audioPret.buffer]
    );
    if (!empreinte || dureeParole < DUREE_PAROLE_MIN) {
      afficherMessage(
        message,
        `Parole trop courte ou trop faible (${dureeParole.toFixed(1)} s détectée). ` +
          "Parle distinctement pendant 5 à 10 secondes sans bruit de fond, puis réessaie.",
        "erreur"
      );
      return false;
    }
    await ajouterProfil({ nom, duree: dureeParole, empreinte });
    champNom.value = "";
    await charger();
    afficherMessage(
      message,
      `✓ Profil vocal « ${nom} » enregistré (${formaterDuree(dureeParole)} de parole claire).`,
      "succes"
    );
    return true;
  }

  // --- 1) Enregistrement au micro (5 à 15 s) ---
  boutonMicro.addEventListener("click", async () => {
    cacherMessage(message);
    if (!Enregistreur.estDisponible()) {
      afficherMessage(message, texteErreur("micro-indisponible"), "erreur");
      return;
    }
    try {
      await enregistreur.demarrer({ modeGroupe: false });
    } catch (erreur) {
      afficherMessage(message, texteErreur(codeErreur(erreur)), "erreur");
      return;
    }
    definirOccupation(true);
    zoneEnregistrement.hidden = false;
    chrono.textContent = "00:00";
    minuteur = setInterval(() => {
      chrono.textContent = formaterHorodatage(enregistreur.duree);
    }, 200);
  });

  boutonValider.addEventListener("click", async () => {
    clearInterval(minuteur);
    const nom = nomSaisi();
    const blob = await enregistreur.arreter();
    zoneEnregistrement.hidden = true;
    if (!blob || blob.size === 0) {
      definirOccupation(false);
      afficherMessage(message, texteErreur("fichier-vide"), "erreur");
      return;
    }
    try {
      const audio = await decoderAudio(blob);
      const echantillons = extraireMono(audio, 0, Math.min(audio.duration, EXTRAIT_IMPORT_MAX));
      await enregistrerEmpreinteDepuisAudio(echantillons, nom);
    } catch (erreur) {
      console.error(erreur);
      afficherMessage(message, texteErreur(erreur.code ?? codeErreur(erreur)), "erreur");
    } finally {
      definirOccupation(false);
    }
  });

  boutonAnnuler.addEventListener("click", () => {
    clearInterval(minuteur);
    enregistreur.annuler();
    zoneEnregistrement.hidden = true;
    definirOccupation(false);
    cacherMessage(message);
  });

  // --- 2) Import d'un court extrait audio ---
  boutonFichier.addEventListener("click", () => champFichier.click());
  champFichier.addEventListener("change", async () => {
    const fichier = champFichier.files[0];
    champFichier.value = "";
    if (!fichier) return;
    cacherMessage(message);
    definirOccupation(true);
    const nom = champNom.value.replace(/\s+/g, " ").trim().slice(0, 40) || fichier.name.replace(/\.[^.]+$/, "").slice(0, 40) || nomSaisi();
    try {
      const audio = await decoderAudio(fichier);
      const echantillons = extraireMono(audio, 0, Math.min(audio.duration, EXTRAIT_IMPORT_MAX));
      await enregistrerEmpreinteDepuisAudio(echantillons, nom);
    } catch (erreur) {
      console.error(erreur);
      afficherMessage(message, texteErreur(erreur.code ?? codeErreur(erreur)), "erreur");
    } finally {
      definirOccupation(false);
    }
  });

  // --- 3) Liste des profils enregistrés ---
  function afficherListe() {
    liste.replaceChildren();
    vide.hidden = profils.length > 0;
    for (const p of profils) {
      const li = document.createElement("li");
      li.className = "profil-item";

      const caseActif = document.createElement("input");
      caseActif.type = "checkbox";
      caseActif.checked = p.actif !== false;
      caseActif.setAttribute("aria-label", `Activer le profil vocal « ${p.nom} »`);
      caseActif.addEventListener("change", async () => {
        p.actif = caseActif.checked;
        await mettreAJourProfil(p);
        surChangement?.(profilsActifs());
      });

      const infos = document.createElement("div");
      infos.className = "profil-item__infos";
      const titre = document.createElement("strong");
      titre.textContent = p.nom;
      const detail = document.createElement("span");
      detail.className = "petit";
      detail.textContent = `${formaterDuree(p.duree)} de voix`;
      infos.append(titre, detail);

      const actions = document.createElement("div");
      actions.className = "profil-item__actions";

      const btnRenommer = document.createElement("button");
      btnRenommer.type = "button";
      btnRenommer.className = "bouton bouton--petit";
      btnRenommer.textContent = "✏️";
      btnRenommer.setAttribute("aria-label", `Renommer « ${p.nom} »`);
      btnRenommer.addEventListener("click", async () => {
        const nouveau = await demanderTexte({
          titre: "Renommer le profil vocal",
          etiquette: "Nom du joueur ou du personnage",
          valeurInitiale: p.nom,
          maxLength: 40,
          libelleValider: "Renommer",
        });
        if (!nouveau) return;
        p.nom = nouveau;
        await mettreAJourProfil(p);
        await charger();
      });

      const btnSupprimer = document.createElement("button");
      btnSupprimer.type = "button";
      btnSupprimer.className = "bouton bouton--petit bouton--discret";
      btnSupprimer.textContent = "🗑️";
      btnSupprimer.setAttribute("aria-label", `Supprimer le profil « ${p.nom} »`);
      btnSupprimer.addEventListener("click", async () => {
        const ok = await demanderConfirmation({
          titre: "Supprimer ce profil vocal ?",
          texte: `Le profil « ${p.nom} » sera retiré de cet appareil.`,
          libelleConfirmer: "Supprimer",
        });
        if (!ok) return;
        await supprimerProfil(p.id);
        await charger();
      });

      actions.append(btnRenommer, btnSupprimer);
      li.append(caseActif, infos, actions);
      liste.append(li);
    }
  }

  charger();

  return {
    get profilsActifs() {
      return profilsActifs();
    },
    get tousLesProfils() {
      return [...profils];
    },
    async definirProfilsActifs(ids) {
      const cibles = new Set(ids || []);
      for (const p of profils) {
        const doitEtreActif = cibles.has(p.id);
        if ((p.actif !== false) !== doitEtreActif) {
          p.actif = doitEtreActif;
          await mettreAJourProfil(p);
        }
      }
      afficherListe();
      surChangement?.(profilsActifs());
    },
    rafraichir: charger,
    activer(actif) {
      majBoutons(actif);
    },
  };
}
