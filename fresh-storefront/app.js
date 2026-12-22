const toast=document.getElementById('toast');let toastTimer;
function showToast(message){toast.textContent=message;toast.classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>toast.classList.remove('show'),2800)}
const dialog=document.getElementById('actionDialog'),title=document.getElementById('dialogTitle'),copy=document.getElementById('dialogText'),body=document.getElementById('dialogBody');
function openDialog(type){const content={
 join:['Join the movement.','Bread XP registration will be connected to the secure account system in the next build. Your referral rewards will only be recorded after a qualifying first purchase is verified.','<input aria-label="Your name" placeholder="Your name" disabled><input aria-label="Mobile number" placeholder="Mobile number" disabled><small>Account creation is not live in this storefront preview.</small>'],
 login:['Welcome back.','Secure sign-in is being built alongside the new account system.','<input aria-label="Mobile number" placeholder="Mobile number" disabled><input aria-label="Password" placeholder="Password" type="password" disabled><small>Sign-in is not live in this storefront preview.</small>'],
 notify:['Stay in the loop.','We’ll share new product updates when the expanded menu is ready.','<input aria-label="Mobile number" placeholder="Mobile number" disabled><small>Notifications will be enabled with account registration.</small>']
}[type];title.textContent=content[0];copy.textContent=content[1];body.innerHTML=content[2];dialog.showModal()}
document.querySelectorAll('[data-open]').forEach(button=>button.addEventListener('click',()=>openDialog(button.dataset.open)));
document.querySelectorAll('.add-product').forEach(button=>button.addEventListener('click',()=>{showToast(button.dataset.product+' added to your interest list. Checkout is coming soon.');}));
const toggle=document.getElementById('menuToggle'),nav=document.getElementById('mainNav');toggle.addEventListener('click',()=>{const open=nav.classList.toggle('open');toggle.setAttribute('aria-expanded',String(open));toggle.textContent=open?'×':'☰'});nav.querySelectorAll('a').forEach(link=>link.addEventListener('click',()=>{nav.classList.remove('open');toggle.setAttribute('aria-expanded','false');toggle.textContent='☰'}));
document.getElementById('year').textContent=new Date().getFullYear();
