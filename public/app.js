const statusElement = document.querySelector("#status");
const pairButton = document.querySelector("#pair-button");
const pairForm = document.querySelector("#pair-form");

pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  statusElement.textContent =
    "Pairing is not enabled yet. The backend connection and session protections must be completed first.";
});

pairButton.disabled = true;