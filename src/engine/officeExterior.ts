import type { Graphics } from 'pixi.js';
import type { OfficeLocation } from '../types/office';

/** Static scenery uses the same tile projection as the rooms. All props live outside the playable floor. */
export function drawOfficeExterior(g: Graphics, w: number, h: number, location: OfficeLocation) {
  g.clear();
  const at = (x: number, y: number, z = 0) => ({ x:(x-y)*32, y:(x+y)*16-z });
  const plane = (x:number,y:number,dx:number,dy:number,color:number,z=0) =>
    g.poly([at(x,y,z),at(x+dx,y,z),at(x+dx,y+dy,z),at(x,y+dy,z)]).fill(color);
  function block(x:number,y:number,dx:number,dy:number,top:number,height:number,cap:number,left:number,right:number) {
    const bottom=top-height;
    g.poly([at(x,y+dy,top),at(x+dx,y+dy,top),at(x+dx,y+dy,bottom),at(x,y+dy,bottom)]).fill(left);
    g.poly([at(x+dx,y,top),at(x+dx,y+dy,top),at(x+dx,y+dy,bottom),at(x+dx,y,bottom)]).fill(right);
    plane(x,y,dx,dy,cap,top);
  }
  function tree(x:number,y:number,small=false) {
    const p=at(x,y), r=small?11:17;
    g.ellipse(p.x+3,p.y+2,r*1.2,r*.44).fill({color:0x233e40,alpha:.35});
    g.rect(p.x-2,p.y-r,4,r).fill(0x806752);
    g.ellipse(p.x,p.y-r*1.7,r,r*1.22).fill(0x4c796a);
    g.ellipse(p.x-3,p.y-r*2,r*.82,r*.96).fill(0x83a482);
    g.ellipse(p.x-5,p.y-r*2.32,r*.38,r*.40).fill(0xa5b78c);
  }
  const ground={studio:0x3e594e,city:0x47545a,plaza:0x51636b,seaside:0x437f89}[location];
  plane(-45,-45,w+90,h+90,ground,-10);
  if (location === 'seaside') {
    for (let x=-8;x<w+12;x+=2.8) for(let y=-8;y<h+12;y+=2.3) {
      if(x>=0 && x<w && y>=0 && y<h) continue;
      const p=at(x,y,-7), shift=Math.sin(x*5+y)*9;
      g.moveTo(p.x+shift,p.y).quadraticCurveTo(p.x+7+shift,p.y+3,p.x+18+shift,p.y-1).stroke({color:0xa7d9cd,alpha:.42,width:1.6});
    }
    plane(-1.9,-1.9,w+3.8,h+3.8,0x78afa6,-8);
    plane(-1.55,-1.55,w+3.1,h+3.1,0xe0c591,-7);
    // Timber jetty and mooring posts on the exposed front shore.
    for(let n=0;n<15;n++) plane(w*.74,h+1.3+n*.23,1.35,.205, n%3?0xb79069:0xc8a27a,-3);
    for (const y of [h+1.6,h+4.45]) for(const x of [w*.74,w*.74+1.25]) block(x,y,.12,.12,5,14,0xe0c69b,0x7c6654,0x625747);
    for (const x of [w*.23,w*.43]) {
      const p=at(x,h+.95), canopy=p.y-20;
      g.ellipse(p.x+5,p.y+2,12,4).fill(0xb4a477);
      g.rect(p.x-1,p.y-20,2,20).fill(0x80694e);
      for(let i=0;i<8;i++) {
        const a=i*Math.PI/4,b=a+Math.PI/4;
        g.poly([p.x,canopy-6,p.x+Math.cos(a)*13,canopy+Math.sin(a)*6,p.x+Math.cos(b)*13,canopy+Math.sin(b)*6])
          .fill(i%2?0xf3e1b1:0xc98270);
      }
    }
  } else if (location === 'city') {
    plane(-7,-4.7,w+14,2.6,0x39464d,-7);
    for(let x=-6;x<w+7;x+=2.5) plane(x,-3.45,1,.07,0xd4bd87,-6);
    for(let y=-4.55;y<-2.2;y+=.35) plane(w*.65,y,.8,.17,0xcdd0bf,-6);
    for(let x=0;x<w;x+=5) {
      block(x,-6.8,3,1.7,37,44,0xa88370,0x8f6c60,0x735c56);
      for(let n=0;n<4;n++) {
        const a=x+.25+n*.65,b=-5.09;
        g.poly([at(a,b,28),at(a+.37,b,28),at(a+.37,b,13),at(a,b,13)]).fill(0xc5d4c8);
      }
      const door=at(x+1.35,-5.085,0);
      g.poly([at(x+1.15,-5.085,8),at(x+1.6,-5.085,8),at(x+1.6,-5.085,-6),at(x+1.15,-5.085,-6)]).fill(0x596b69);
      g.circle(door.x+2,door.y+1,1.1).fill(0xe5ce98);
      block(x-.05,-6.85,3.1,1.8,39,3,0xcaa087,0xa47d6a,0x967362);
      tree(x+.7,-1.65,true);
    }
  } else if (location === 'plaza') {
    plane(-3,-3,w+6,h+6,0x829199,-8);
    for(let x=-3;x<w+3;x+=2) plane(x,-3,.035,h+6,0x637980,-7);
    for(let y=-3;y<h+3;y+=2) plane(-3,y,w+6,.035,0x637980,-7);
    for(let x=1;x<w;x+=5) {
      const height=57+(Math.round(x)%3)*16;
      block(x,-5.4,2.8,2,height,height+8,0x9cbbc0,0x557887,0x436470);
      for(let z=7;z<height-2;z+=13) {
        const a=at(x,-3.39,z), b=at(x+2.8,-3.39,z);
        g.moveTo(a.x,a.y).lineTo(b.x,b.y).stroke({color:0x9ebac0,width:2});
      }
      for(let n=1;n<4;n++) {
        const a=at(x+n*.7,-3.39,-4), b=at(x+n*.7,-3.39,height-2);
        g.moveTo(a.x,a.y).lineTo(b.x,b.y).stroke({color:0x7294a0,width:1.4});
      }
    }
    for(let y=1;y<h;y+=4) {block(-2.4,y,.85,1.6,1,8,0x8ca58b,0x586b69,0x62797b);tree(-2,y+.8,true);}
  } else {
    // A gravel garden path and raised beds frame the starter courtyard.
    plane(-2,-2,w+4,h+4,0x84937a,-8);
    plane(-1.35,-1.35,w+2.7,h+2.7,0xb5ae8f,-7);
    for(let x=1;x<w;x+=4) {
      block(x,-2.35,2,.8,-3,5,0x729376,0x576b59,0x697864);
      tree(x+.7,-1.95,(x%3)===0);
    }
    for(let y=1;y<h;y+=4) tree(-1.9,y);
    for (let n=0;n<5;n++) plane(w*.48,h+.24+n*.37,1.2,.27,0xc5bba0,-5);
    for(let x=1;x<w;x+=4) {
      block(x,h+.9,2,.6,-3,5,0x6e8b6b,0x566958,0x647560);
      for(let n=0;n<6;n++) {const p=at(x+.2+n*.29,h+1.2+Math.sin(n)*.14,0);g.circle(p.x,p.y,2.3).fill(n%2?0xe6c685:0xca9a8c);}
    }
  }
  block(-.22,-.22,w+.44,h+.44,0,8,0xcac2a8,0x827f70,0x6a756f);
}
