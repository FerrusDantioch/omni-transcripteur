// ==========================================================
// Zone « Reconnaître les intervenants » (dans la carte
// « Nouvelle transcription ») : interrupteur, nombre de voix,
// état des modèles de voix et avertissements.
// ==========================================================

import { formaterTaille } from "../outils/format.js";
import { texteErreur, afficherMessage } from "./messages.js";

const $ = (id) => document.getElementById(id);

// En dessous de cette mémoire (en Go), la reconnaissance des voix risque d'échouer
const MEMOIRE_CONSEILLEE = 4;

export function creerZoneIntervenants({ intervenants, nombreVoix, analyseVoix, surChangement, surTelecharger }) {
  const interrupteur = $("choix-intervenants");
  const zone = $("zone-intervenants");
  const choixNombre = $("nombre-voix");
  const choixPrecision = $("precision-voix");
  const profilsInfo = $("voix-profils-info");
  const etat = $("voix-etat");
  const barre = $("voix-barre");
  const boutonTelecharger = $("bouton-telecharger-voix");
  const avertissement = $("voix-avertissement");

  interrupteur.checked = intervenants;
  choixNombre.value = nombreVoix;
  if (choixPrecision && analyseVoix) choixPrecision.value = analyseVoix;
  zone.hidden = !intervenants;

  interrupteur.addEventListener("change", () => {
    zone.hidden = !interrupteur.checked;
    surChangement({ intervenants: interrupteur.checked });
  });
  choixNombre.addEventListener("change", () => surChangement({ nombreVoix: choixNombre.value }));
  choixPrecision?.addEventListener("change", () => surChangement({ analyseVoix: choixPrecision.value }));
  boutonTelecharger.addEventListener("click", () => surTelecharger());

  // Téléphone avec peu de mémoire : on prévient (la fonction reste possible)
  const memoire = navigator.deviceMemory; // en Go, approximatif (Chrome seulement)
  if (memoire && memoire < MEMOIRE_CONSEILLEE) {
    afficherMessage(
      avertissement,
      `Ce téléphone a peu de mémoire (environ ${memoire} Go) : la reconnaissance des intervenants ` +
        "risque d'échouer sur les longs enregistrements. En cas de problème, désactive-la : " +
        "la transcription fonctionnera normalement, sans distinction de voix.",
      "erreur"
    );
  }

  return {
    get actif() {
      return interrupteur.checked;
    },

    // null = automatique, sinon 2 à 8
    get nombreVoix() {
      return choixNombre.value === "auto" ? null : Number(choixNombre.value);
    },

    get analyseVoix() {
      return choixPrecision?.value || "approfondie";
    },

    // Les modèles de voix sont-ils déjà sur l'appareil ?
    afficherEtat({ present }) {
      barre.hidden = true;
      if (present) {
        etat.textContent = "✓ Modèles des voix téléchargés : fonctionne hors ligne.";
        boutonTelecharger.hidden = true;
      } else {
        etat.textContent =
          "Les modèles des voix (≈ 32 Mo) seront téléchargés à la première utilisation, " +
          "ou dès maintenant avec le bouton ci-dessous.";
        boutonTelecharger.hidden = false;
        boutonTelecharger.disabled = false;
      }
    },

    afficherTelechargement(recu, total) {
      boutonTelecharger.disabled = true;
      barre.hidden = false;
      const pourcentage = total > 0 ? Math.min(100, Math.floor((recu / total) * 100)) : 0;
      barre.value = pourcentage;
      etat.textContent = `Téléchargement des modèles des voix : ${formaterTaille(recu)} sur ${formaterTaille(total)} (${pourcentage} %)`;
    },

    afficherErreur(code) {
      barre.hidden = true;
      boutonTelecharger.hidden = false;
      boutonTelecharger.disabled = false;
      etat.textContent = texteErreur(code);
    },

    afficherProfilsActifs(profils = []) {
      if (!profilsInfo) return;
      if (profils.length === 0) {
        profilsInfo.hidden = true;
        profilsInfo.textContent = "";
      } else {
        const noms = profils.map((p) => p.nom).join(", ");
        const s = profils.length > 1 ? "s" : "";
        profilsInfo.textContent = `🎭 ${profils.length} profil${s} vocal${profils.length > 1 ? "ux" : ""} actif${s} : ${noms}.`;
        profilsInfo.hidden = false;
      }
    },

    // Active la reconnaissance des intervenants (bouton « Importer une partie » du Mode JDR)
    allumer() {
      if (interrupteur.checked) return;
      interrupteur.checked = true;
      zone.hidden = false;
      surChangement({ intervenants: true });
    },

    definirNombreVoix(valeur) {
      if (["auto", "2", "3", "4", "5", "6", "7", "8"].includes(valeur)) {
        choixNombre.value = valeur;
      }
    },

    // Grise les choix pendant un enregistrement ou une transcription
    activer(actif) {
      interrupteur.disabled = !actif;
      choixNombre.disabled = !actif;
      if (choixPrecision) choixPrecision.disabled = !actif;
      if (!actif) boutonTelecharger.disabled = true;
      else if (barre.hidden) boutonTelecharger.disabled = false;
    },
  };
}
