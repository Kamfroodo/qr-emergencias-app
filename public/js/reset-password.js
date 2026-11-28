// reset-password.js - Lógica de reset-password.html (en archivo aparte para que la CSP no permita scripts inline).

// El token se quita de la barra de direcciones en cuanto se lee: así no queda
// en el historial ni se ve en una captura de pantalla.
const token = new URLSearchParams(location.search).get('token');
history.replaceState(null, '', location.pathname);

const statusBox = document.getElementById('statusBox');
const statusMessage = document.getElementById('statusMessage');
const resetContent = document.getElementById('resetContent');
const userEmail = document.getElementById('userEmail');
const form = document.getElementById('resetForm');
const btnSubmit = document.getElementById('btnSubmit');
const alertBox = document.getElementById('alertBox');
const SUBMIT_LABEL = btnSubmit.textContent;

function showStatusError(text) {
  statusBox.className = 'status-box error';
  statusMessage.textContent = text;
}

function showAlert(text, type = 'error') {
  alertBox.textContent = text;
  alertBox.className = `message-box ${type}`;
}

async function checkLink() {
  if (!token) {
    return showStatusError('Enlace inválido o incompleto. Pide uno nuevo al administrador.');
  }
  try {
    const response = await fetch(`/api/auth/password-reset/${encodeURIComponent(token)}`);
    const result = await response.json();
    if (!response.ok) {
      return showStatusError(`${result.error || 'El enlace ya no está disponible.'} Pide uno nuevo al administrador.`);
    }
    statusBox.hidden = true;
    userEmail.textContent = result.email;
    resetContent.hidden = false;
    document.getElementById('password').focus();
  } catch {
    showStatusError('No se pudo conectar con el servidor. Verifica tu conexión e inténtalo nuevamente.');
  }
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  alertBox.className = 'message-box';

  const password = document.getElementById('password').value;
  const confirmPassword = document.getElementById('confirmPassword').value;
  if (password.length < 12) {
    return showAlert('La contraseña debe tener al menos 12 caracteres.');
  }
  if (password !== confirmPassword) {
    return showAlert('Las contraseñas no coinciden.');
  }

  btnSubmit.disabled = true;
  btnSubmit.textContent = 'Guardando…';
  try {
    const response = await fetch('/api/auth/password-reset/complete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, password }),
    });
    const result = await response.json();
    if (!response.ok) {
      btnSubmit.disabled = false;
      btnSubmit.textContent = SUBMIT_LABEL;
      return showAlert(result.error || 'No se pudo cambiar la contraseña.');
    }
    form.reset();
    showAlert('Contraseña actualizada. Te llevamos al inicio de sesión…', 'success');
    setTimeout(() => {
      location.replace(`/login.html?email=${encodeURIComponent(result.email)}`);
    }, 1800);
  } catch {
    btnSubmit.disabled = false;
    btnSubmit.textContent = SUBMIT_LABEL;
    showAlert('Error de conexión con el servidor. Inténtalo nuevamente.');
  }
});

checkLink();
