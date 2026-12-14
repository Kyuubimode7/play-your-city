// In-page confirm dialog (window.confirm is blocked in some embedded browsers).
export function ask(message, okLabel = 'OK') {
  return new Promise(resolve => {
    const back = document.createElement('div');
    back.className = 'askBack';
    back.innerHTML = `<div class="askBox"><div class="askMsg"></div><div class="askBtns"><button class="no">Cancel</button><button class="yes"></button></div></div>`;
    back.querySelector('.askMsg').textContent = message;
    back.querySelector('.yes').textContent = okLabel;
    const done = v => { back.remove(); removeEventListener('keydown', key, true); resolve(v); };
    const key = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } if (e.key === 'Enter') { e.stopPropagation(); done(true); } };
    back.querySelector('.yes').onclick = () => done(true);
    back.querySelector('.no').onclick = () => done(false);
    back.onclick = e => { if (e.target === back) done(false); };
    addEventListener('keydown', key, true);
    document.body.appendChild(back);
    back.querySelector('.yes').focus();
  });
}
