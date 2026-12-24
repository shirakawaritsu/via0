// Draw the same small scene on screen and in the exported PNG.
function drawMeadow(canvas) {
  const ctx = canvas.getContext('2d');
  let seed = 604;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296);
  const box = (color,x,y,w=1,h=1) => {
    ctx.fillStyle=color;
    ctx.fillRect(Math.round(x),Math.round(y),Math.round(w),Math.round(h));
  };
  const oval = (color,x,y,rx,ry) => {
    for (let dy=-ry;dy<=ry;dy++) {
      const width=Math.round(rx*Math.sqrt(1-(dy/ry)**2));
      box(color,x-width,y+dy,2*width+1);
    }
  };
  const blue=['#629ce2','#70ade9','#81bbef','#91caf3','#a6d6f7','#bbe3f7','#d1eff9'];
  blue.forEach((c,i)=>{
    box(c,0,i*9,160,9);
    for (let x=0;i && x<160;x++) if(x%2) box(c,x,i*9-1);
  });
  function cloud(x,y,lobes) {
    for(const [dx,r] of lobes) {
      oval('#c0daf1',x+dx,y-r+2,r+2,r);
      oval('#fffef4',x+dx-1,y-r-1,r+1,r);
    }
    for (const [dx,r] of lobes) oval('#fffef4',x+dx-1,y-r-1,r,r);
    box('#daf1fb',x-6,y-1,lobes.at(-1)[0]+10,2);
    box('#fdfdf3',x-13,y,8);
    box('#d4eafa',x+6,y+4,13);
  }
  cloud(17,25,[[0,2],[6,5],[15,8],[22,6],[29,3],[35,1]]);
  cloud(109,38,[[0,2],[9,6],[18,10],[29,14],[38,12],[48,8],[58,4]]);
  cloud(66,40,[[0,1],[5,3],[10,2],[14,1]]);
  for(const [x,y] of [[81,18],[87,15]]) {
    box('#395996',x-2,y-1,2);box('#395996',x,y);box('#395996',x+1,y-1,2);
  }
  for(let x=0;x<160;x++){
    const back=Math.round(50+3*Math.cos(x/12)+1.7*Math.sin(x/5)+random());
    box('#88bada',x,back,1,16);
    box('#649cad',x,back+4,1,14);
    const hill=Math.round(55+4*Math.sin(x/31));
    box('#9ec784',x,hill,1,20);
    box('#72ae83',x,hill+3,1,13);
    const y=Math.round(60+4*Math.cos((x-20)/29));
    box('#d9df79',x,y,1,26);
    box('#aacd69',x,y+3,1,26);
    box('#77b363',x,Math.round(69-7*Math.cos(x/36)),1,28);
    box('#519767',x,Math.round(79-7*Math.cos((x-10)/29)),1,24);
    if(random()<.7) box('#6ca05f',x,y+4+random()*2);
  }
  // The path winds up to the tree on the right ridge.
  for(let i=0;i<30;i++){
    const t=i/29, x=96-40*t+12*Math.sin(t*5),r=1+Math.round(10*t*t);
    box('#c29f62',x-r-1,56+i,2*r+3);
    box(i<11?'#fff0b9':'#f3d798',x-r,56+i,2*r+1);
    if(i>10)box('#dfbd81',x-r+random()*2*r,56+i,2);
  }
  oval('#669759',119,59,14,1);
  box('#584f4b',111,45,3,14);box('#956744',111,50,1,8);
  box('#584f4b',109,50,2,3);box('#584f4b',107,48,2,3);
  for(const [x,y,r] of [[109,46,7],[117,47,5],[105,44,5],[113,41,7],[109,40,5]]){
    oval('#306863',x,y+1,r+1,r-1);
    oval('#428454',x-1,y-1,r,r-2);
    oval('#73a84b',x-2,y-2,r-2,r-3);
    box('#acca58',x-3,y-r+1,3);
  }
  for(let i=0;i<135;i++){
    const x=Math.floor(random()*159),y=67+Math.floor(random()*19);
    if(x>28&&x<101)continue;
    box(i%3?'#aecb61':'#397e60',x,y,random()*2+1);
    if(i%5===0)box(i%2?'#fffbe1':'#ffdb69',x,y-1);
  }
}

export function initEnding(isPhone,bridge) {
  const canvas=document.querySelector('#meadow');
  drawMeadow(canvas);
  const save=document.querySelector('#save-dialog');
  const preview=document.querySelector('#picture-dialog');
  const sendDialog=document.querySelector('#send-dialog');
  const paneQr=document.querySelector('#send-pane-qr');
  const paneStream=document.querySelector('#send-pane-stream');
  const qrGrid=document.querySelector('#send-qr-grid');
  const qrBox=document.querySelector('#send-qr-svg');
  const qrWarn=document.querySelector('#send-qr-local-warn');
  const sendError=document.querySelector('#send-dialog-error');
  const btnStart=document.querySelector('#send-start');
  const txCanvas=document.querySelector('#ending-tx-canvas');
  const transfer=document.querySelector('#last-send');
  const message=document.querySelector('#last-message');
  const filename='untitled.png';
  let file, url;
  async function prepare(){
    if (file) return;
    const image=document.createElement('canvas');
    image.width=canvas.width*8;
    image.height=canvas.height*8;
    const ctx=image.getContext('2d');
    ctx.imageSmoothingEnabled=false;
    ctx.drawImage(canvas,0,0,image.width,image.height);
    const blob=await new Promise(resolve=>image.toBlob(resolve,'image/png'));
    if(!blob) throw new Error('PNG export failed');
    file=new File([blob],filename,{type:'image/png'});
    url=URL.createObjectURL(file);
  }
  function setSendError(msg=''){
    sendError.textContent=msg;
    sendError.hidden=!msg;
  }
  function setStep(step){
    const isStream=step==='stream';
    sendDialog.dataset.step=step;
    paneQr.hidden=isStream;
    paneStream.hidden=!isStream;
  }
  function renderDialogQr(){
    const {showQr,qrSvg}=bridge.getQrState();
    qrGrid.classList.toggle('is-no-qr',!showQr);
    qrBox.innerHTML=showQr?qrSvg:'';
    qrWarn.hidden=showQr;
  }
  function label(){
    transfer.setAttribute('aria-label',isPhone()?'スマホで見る（この端末で絵を拡大）':'スマホで見る');
  }
  label();
  addEventListener('resize',label);
  document.querySelector('#last-save').onclick=async()=>{
    message.textContent='';
    try { await prepare(); save.showModal(); }
    catch { message.textContent='絵を用意できませんでした。もう一度お試しください。'; }
  };
  document.querySelector('#save-confirm').onclick=()=>{
    if (!save.open || !url) return;
    save.close();
    const link=document.createElement('a');
    link.href=url;
    link.download=filename;
    document.body.append(link);
    link.click();
    link.remove();
  };
  transfer.onclick=async()=>{
    transfer.disabled=true;
    message.textContent='';
    try{
      await prepare();
      if(isPhone()){
        document.querySelector('#preview-image').src=url;
        preview.showModal();
      } else {
        setSendError('');
        setStep('qr');
        renderDialogQr();
        sendDialog.showModal();
        btnStart.focus({preventScroll:true});
        bridge.preload?.(file);
      }
    } catch {message.textContent='絵を開けませんでした。もう一度お試しください。';}
    finally {transfer.disabled=false;}
  };
  btnStart.onclick=async()=>{
    if(!file) return;
    btnStart.disabled=true;
    setSendError('');
    try{
      await bridge.startStream(file,txCanvas);
      if(!sendDialog.open) {
        bridge.stopStream();
        return;
      }
      setStep('stream');
      document.querySelector('#send-stream-heading')?.focus({preventScroll:true});
    } catch(err){
      setSendError(err?.message||'送信コードを表示できませんでした。もう一度お試しください。');
    } finally {
      btnStart.disabled=false;
    }
  };
  document.querySelector('#send-back-qr').onclick=()=>{
    bridge.stopStream();
    setSendError('');
    setStep('qr');
    btnStart.focus({preventScroll:true});
  };
  document.querySelector('#send-cancel').onclick=()=>sendDialog.close();
  document.querySelector('#send-stop').onclick=()=>sendDialog.close();
  sendDialog.addEventListener('close',()=>{
    bridge.stopStream();
    setSendError('');
    setStep('qr');
  });
}
